/**
 * Provian as an ERC-8004 validator (core/erc8004/validations.ts).
 *
 * Agent API credentials, for the agent's own record only:
 *   POST /v1/agent/wallet/:wallet_id/validations                          open (or resume) a request
 *   POST /v1/agent/wallet/:wallet_id/validations/:request_hash/challenge  the presentation challenge
 *   POST /v1/agent/wallet/:wallet_id/validations/:request_hash/presentation  hand over the presentation
 *   GET  /v1/agent/wallet/:wallet_id/validations/:request_hash            where it stands; moves it along
 *
 * Public, free and permanent, with no account:
 *   GET /v1/validations                          the validator address and the registries
 *   GET /v1/validations/:request_hash            the signed answer, byte for byte (a browser gets the page)
 *   GET /v1/validations/:request_hash/request    the request document, byte for byte
 *   GET /v1/validations/:request_hash/status     the state and both Base transactions
 */
import { Router, type Request, type Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { BurnConsumptionError } from '../core/commons/burn-consumption';
import {
  acceptValidationPresentation, advanceValidation, challengeValidation, isRequestHash, markAnswerRead, openValidation,
  publicValidationStatus, readValidation, ValidationError, VALIDATION_PAGE_BASE, VALIDATION_TAG,
  type ValidationDeps, type ValidationRow,
} from '../core/erc8004/validations';
import { createValidationRegistry, ERC8004_CHAIN_ID, ERC8004_IDENTITY_REGISTRY, ERC8004_VALIDATION_REGISTRY } from '../core/erc8004/registry';
import type { AgentWalletDocument } from '../core/agent-wallet/types';
import { createAgentAuthMiddleware } from './middleware/agent-auth';
import { rateLimitIpKey } from '../rate-limit-bucket';
import type { PresentRateLimiter } from './present';

export const VALIDATION_OPENS_PER_HOUR = 60;
export const VALIDATION_PUBLIC_READS_PER_MIN = 120;

export type ValidationRouterDeps = ValidationDeps & { readonly cache: PresentRateLimiter };

function fail(res: Response, error: unknown): void {
  if (error instanceof ValidationError) { res.status(error.status).json({ error: error.message, reason: error.code }); return; }
  if (error instanceof BurnConsumptionError) { res.status(error.status).json({ error: error.message, reason: 'burn_unusable' }); return; }
  console.error('[ERC8004] request failed:', error instanceof Error ? error.message : 'unknown');
  res.status(503).json({ error: 'the validator is temporarily unavailable; retry shortly', reason: 'validation_unavailable' });
}

export function createAgentValidationsRouter(deps: ValidationRouterDeps): Router {
  const router = Router();
  const authenticateAgent = createAgentAuthMiddleware(deps.db);
  const run = (action: (wallet: AgentWalletDocument, req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
      const wallet = req.agentWallet;
      if (!wallet || wallet.id !== req.params.wallet_id) { res.status(403).json({ error: 'Access denied - wallet_id mismatch' }); return; }
      res.set('Cache-Control', 'no-store');
      try { await action(wallet, req, res); } catch (error) { fail(res, error); }
    };

  router.post('/:wallet_id/validations', authenticateAgent, run(async (wallet, req, res) => {
    const limit = await deps.cache.checkRateLimit(`erc8004-open:${wallet.id}`, VALIDATION_OPENS_PER_HOUR, 3600);
    if (!limit.allowed) { res.set('Retry-After', String(limit.retryAfter ?? 3600)); res.status(429).json({ error: 'rate_limited' }); return; }
    res.json(await openValidation(deps, wallet, req.body));
  }));
  router.post('/:wallet_id/validations/:request_hash/challenge', authenticateAgent, run(async (wallet, req, res) => {
    res.json(await challengeValidation(deps, wallet, req.params.request_hash));
  }));
  router.post('/:wallet_id/validations/:request_hash/presentation', authenticateAgent, run(async (wallet, req, res) => {
    const hash = req.params.request_hash;
    await acceptValidationPresentation(deps, wallet, hash, (req.body as { token?: unknown } | undefined)?.token);
    res.status(202).json(publicValidationStatus(await readValidation(deps.db, hash) as ValidationRow));
  }));
  router.get('/:wallet_id/validations/:request_hash', authenticateAgent, run(async (wallet, req, res) => {
    const row = await readValidation(deps.db, req.params.request_hash);
    if (!row || row.wallet_id !== wallet.id) { res.status(404).json({ error: 'validation_not_found' }); return; }
    let current: ValidationRow | null = row;
    // The presentation is already safe. A step that cannot finish now is finished by a later one.
    try {
      current = await advanceValidation(deps, row.request_hash);
      if (current) await markAnswerRead(deps, current);
    }
    catch (error) { console.error(`[ERC8004] answer ${row.request_hash} did not advance:`, error instanceof Error ? error.message : 'unknown'); }
    res.json(publicValidationStatus(current ?? row));
  }));
  return router;
}

export function createPublicValidationsRouter(deps: ValidationRouterDeps): Router {
  const router = Router();
  router.use(async (req, res, next) => {
    try {
      const limit = await deps.cache.checkRateLimit(`rl:validations:ip:${rateLimitIpKey(req.ip || req.socket.remoteAddress || 'unknown')}`, VALIDATION_PUBLIC_READS_PER_MIN, 60);
      if (!limit.allowed) { res.set('Retry-After', String(limit.retryAfter ?? 60)); res.status(429).json({ error: 'rate_limited' }); return; }
    } catch { /* a published answer stays readable through a limiter outage */ }
    next();
  });
  router.get('/', (_req, res) => {
    try {
      res.json({
        validator: createValidationRegistry(deps.env).validatorAddress(), chain_id: ERC8004_CHAIN_ID,
        validation_registry: ERC8004_VALIDATION_REGISTRY, identity_registry: ERC8004_IDENTITY_REGISTRY, tag: VALIDATION_TAG,
      });
    } catch (error) { fail(res, error); }
  });
  const find = (action: (row: ValidationRow, req: Request, res: Response) => void) => async (req: Request, res: Response): Promise<void> => {
    try {
      const row = isRequestHash(req.params.request_hash) ? await readValidation(deps.db, req.params.request_hash) : null;
      if (!row) { res.status(404).json({ error: 'validation_not_found' }); return; }
      action(row, req, res);
    } catch (error) { fail(res, error); }
  };
  const exact = (res: Response, json: string): void => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('application/json').send(json);
  };
  router.get('/:request_hash', find((row, req, res) => {
    // The registry links here: people get the page, programs get the bytes the registry hashed.
    res.vary('Accept');
    if (req.accepts(['json', 'html']) === 'html') { res.set('Cache-Control', 'no-store'); res.redirect(302, `${VALIDATION_PAGE_BASE}?id=${row.request_hash}`); return; }
    if (row.status !== 'answered' || !row.answer_json) { res.set('Cache-Control', 'no-store'); res.status(404).json({ error: 'not_answered', status: row.status }); return; }
    exact(res, row.answer_json);
  }));
  router.get('/:request_hash/request', find((row, _req, res) => exact(res, row.request_json)));
  router.get('/:request_hash/status', find((row, _req, res) => { res.set('Cache-Control', 'no-store'); res.json(publicValidationStatus(row)); }));
  return router;
}
