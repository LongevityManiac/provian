import { Router, type Request, type Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { objectOf } from '../core/witnesses/github-pr-api';
import { GitHubIdentityError } from '../core/witnesses/github-identity-link';
import { prGateApiFor } from '../core/witnesses/github-pr-gate-config';
import { PrGateError } from '../core/witnesses/github-pr-gate';
import { changeGateSetup, checkMaintainerSignIn, PR_GATE_INSTALL_URL, readGateSetup, startMaintainerSignIn, type PrGateSetupDeps } from '../core/witnesses/github-pr-gate-setup';
import { rateLimitIpKey } from '../rate-limit-bucket';

interface Limit { allowed: boolean; error?: 'rate_limit_unavailable' }
export interface GateSetupRateLimiter { checkRateLimitStrict(key: string, limit: number, windowSeconds: number): Promise<Limit> }

/** Maintainer setup. Public paths: every one but the sign-in itself needs a session GitHub approved, checked in the handler. */
export function createGitHubPrGateSetupRouter(db: Firestore, cache: GateSetupRateLimiter, overrides?: Partial<PrGateSetupDeps>): Router {
  const router = Router();
  const run = (action: (req: Request, session: string) => Promise<Record<string, unknown>>) => async (req: Request, res: Response): Promise<void> => {
    res.set('Cache-Control', 'no-store');
    if (process.env.GITHUB_PR_GATE_ENABLED !== 'true') { res.status(503).json({ error: 'pr_gate_unavailable' }); return; }
    try {
      const header = req.headers.authorization ?? '';
      res.json(await action(req, header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''));
    } catch (error) {
      if (error instanceof PrGateError || error instanceof GitHubIdentityError) {
        res.status(error.status).json({ error: error.message, ...(error.message === 'app_not_installed_or_not_a_maintainer' ? { install_url: PR_GATE_INSTALL_URL } : {}) });
      } else res.status(503).json({ error: 'pr_gate_unavailable' });
    }
  };
  const within = async (key: string, limit: number, seconds: number): Promise<void> => {
    const answer = await cache.checkRateLimitStrict(key, limit, seconds);
    if (!answer.allowed) throw new PrGateError(answer.error ? 503 : 429, answer.error ? 'pr_gate_unavailable' : 'rate_limited');
  };
  const deps: PrGateSetupDeps = { db, api: prGateApiFor(db), ...overrides, lookupAllowed: async (githubId) => {
    await within(`pr-gate-setup:account:${githubId}`, 60, 3600);
    // Two App calls each, out of the 5,000 an hour the App has for minting every repository's token.
    await within('pr-gate-setup:lookups', 1000, 3600);
  } };
  const ip = (req: Request): string => rateLimitIpKey(req.ip || req.socket.remoteAddress || 'unknown');
  router.post('/sign-in', run(async (req) => {
    await within(`pr-gate-sign-in:ip:${ip(req)}`, 10, 600);
    // GitHub counts sign-ins per App, and wallet links share this App's count.
    await within('pr-gate-sign-in:all', 300, 3600);
    return startMaintainerSignIn(deps);
  }));
  router.get('/sign-in', run(async (req, session) => {
    await within(`pr-gate-setup:ip:${ip(req)}`, 60, 60);
    return checkMaintainerSignIn(deps, session);
  }));
  router.get('/repos/:owner/:name', run(async (req, session) => {
    await within(`pr-gate-setup:ip:${ip(req)}`, 60, 60);
    return readGateSetup(deps, session, req.params.owner, req.params.name);
  }));
  router.put('/repos/:owner/:name', run(async (req, session) => {
    await within(`pr-gate-setup:ip:${ip(req)}`, 60, 60);
    return changeGateSetup(deps, session, req.params.owner, req.params.name, objectOf(req.body));
  }));
  return router;
}
