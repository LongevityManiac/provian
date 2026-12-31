/**
 * /v1/receipts — publish a work receipt, read it, check it and answer it.
 *
 * Any origin may call these. Publishing is authorized by the issuer's own signature and burn, an
 * answer by the code emailed to the client; nothing here reads an account credential, a cookie or
 * an app's identity. The contract is docs/WORK_RECEIPTS.md.
 */
import { createHash } from 'crypto';
import { Router, type Request, type Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import type { PeGenerationDeps } from '../core/agent-bank/pe-utils';
import { confirmAnswer, parseAnswerRequest, startAnswer, type AnswerDeps } from '../core/receipts/answers';
import { publishReceipt, putActs, readEvidence, startReceipt, type ReceiptDeps } from '../core/receipts/publish';
import { readAnswers, readPublished, ReceiptError } from '../core/receipts/store';
import { rateLimitIpKey } from '../rate-limit-bucket';

export interface ReceiptsRouterDeps extends PeGenerationDeps {
  readonly db: Firestore;
  readonly cache: {
    checkRateLimit(key: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean; retryAfter?: number }>;
    checkRateLimitStrict(key: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean; retryAfter?: number; error?: string }>;
  };
  readonly readAnchorRoot: ReceiptDeps['readAnchorRoot'];
  readonly sendCode: AnswerDeps['sendCode'];
  readonly publicBaseUrl: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly recordBurn?: ReceiptDeps['recordBurn'];
}

class RateLimited extends Error {
  constructor(readonly retryAfter: number) {
    super('rate_limited');
  }
}

export function createReceiptsRouter(deps: ReceiptsRouterDeps): Router {
  const router = Router();
  const { db, cache } = deps;
  const ipOf = (req: Request): string => rateLimitIpKey(req.ip || req.socket.remoteAddress || 'unknown');
  const limit = async (req: Request, what: string, perMinute: number): Promise<void> => {
    const r = await cache.checkRateLimit(`rl:receipts:${what}:ip:${ipOf(req)}`, perMinute, 60);
    if (!r.allowed) throw new RateLimited(r.retryAfter ?? 60);
  };
  /** Email allowances refuse outright when they can't be counted. */
  const strict = async (key: string, max: number, seconds: number): Promise<void> => {
    const r = await cache.checkRateLimitStrict(`rl:receipts:${key}`, max, seconds);
    if (r.error !== undefined) throw new ReceiptError(503, 'temporarily_unavailable');
    if (!r.allowed) throw new RateLimited(r.retryAfter ?? seconds);
  };
  const bearer = (req: Request): string => /^Bearer (rut_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1] ?? '';

  const route = (run: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body = await run(req, res);
      if (!res.headersSent) res.json(body);
    } catch (error) {
      if (error instanceof RateLimited) {
        res.set('Retry-After', String(error.retryAfter));
        res.status(429).json({ error: 'rate_limited' });
      } else if (error instanceof ReceiptError) {
        res.status(error.status).json({ error: error.reason, ...(error.acts !== undefined ? { acts: error.acts } : {}) });
      } else {
        console.error('[Receipts] request failed:', error instanceof Error ? error.message : error);
        res.status(503).json({ error: 'temporarily_unavailable' });
      }
    }
  };

  router.post('/', route(async (req) => {
    await limit(req, 'start', 10);
    return startReceipt(deps, req.body);
  }));
  router.post('/:id/acts', route(async (req) => {
    await limit(req, 'acts', 240);
    return putActs(deps, req.params.id, bearer(req), req.body);
  }));
  router.post('/:id/publish', route(async (req) => {
    await limit(req, 'publish', 10);
    return publishReceipt(deps, req.params.id, bearer(req), req.body);
  }));

  router.get('/:id', route(async (req) => {
    await limit(req, 'read', 120);
    const row = await readPublished(db, req.params.id);
    return {
      receipt_id: row.receipt_id, status: row.status, digest: row.digest, published_at_ms: row.published_at_ms,
      receipt: JSON.parse(row.receipt_json) as unknown, answers: await readAnswers(db, row.receipt_id),
      evidence_url: `${deps.publicBaseUrl}/v1/receipts/${row.receipt_id}/evidence`,
    };
  }));
  router.get('/:id/evidence', route(async (req, res) => {
    await limit(req, 'evidence', 20);
    const evidence = await readEvidence(db, req.params.id);
    res.setHeader('Content-Disposition', `attachment; filename="${evidence.receipt.receipt_id}.json"`);
    return evidence;
  }));

  router.post('/:id/answers', route(async (req) => {
    await limit(req, 'answer', 10);
    const request = parseAnswerRequest(req.body);
    // A receipt that isn't there sends no email and costs no allowance.
    await readPublished(db, req.params.id);
    await strict(`mail:ip:${ipOf(req)}`, 30, 86_400);
    await strict(`mail:receipt:${req.params.id}`, 60, 86_400);
    await strict(`mail:to:${createHash('sha256').update(request.email).digest('hex')}`, 10, 86_400);
    return startAnswer(deps, req.params.id, request);
  }));
  router.post('/:id/answers/:answer_id/confirm', route(async (req) => {
    await limit(req, 'confirm', 20);
    return confirmAnswer(deps, req.params.id, req.params.answer_id, req.body);
  }));
  return router;
}
