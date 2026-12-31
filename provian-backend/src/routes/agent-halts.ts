/**
 * POST /v1/agent-halts — an agent's owner halts it at every gate, or lifts the halt.
 *
 * No account credential: the owner's own wallet signature is the authorization
 * (`core/agent-wallet/owner-halt.ts`), so every app, the CLI and the SDK send the same request.
 */
import { Router, type Request, type Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { applyOwnerHalt, OwnerHaltError } from '../core/agent-wallet/owner-halt';
import { rateLimitIpKey } from '../rate-limit-bucket';

export const AGENT_HALTS_IP_LIMIT_PER_MIN = 30;

export interface AgentHaltsRouterDeps {
  readonly db: Firestore;
  readonly cache: { checkRateLimit(key: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean; retryAfter?: number }> };
  readonly now?: () => number;
}

export function createAgentHaltsRouter(deps: AgentHaltsRouterDeps): Router {
  const router = Router();
  router.post('/', async (req: Request, res: Response): Promise<void> => {
    try {
      const ip = rateLimitIpKey(req.ip || req.socket.remoteAddress || 'unknown');
      const limit = await deps.cache.checkRateLimit(`rl:agent-halts:ip:${ip}`, AGENT_HALTS_IP_LIMIT_PER_MIN, 60);
      if (!limit.allowed) {
        res.set('Retry-After', String(limit.retryAfter || 60));
        res.status(429).json({ error: 'rate_limited' });
        return;
      }
      const { agent_wallet_id: agentWalletId, action, signed_at_ms: signedAtMs, signature } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof agentWalletId !== 'string' || !/^wallet_aw_[A-Za-z0-9-]{8,128}$/.test(agentWalletId)
        || (action !== 'halt' && action !== 'lift')
        || typeof signedAtMs !== 'number' || !Number.isSafeInteger(signedAtMs) || signedAtMs <= 0
        || signedAtMs > 8_640_000_000_000_000
        || typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
        res.status(400).json({ error: 'agent_wallet_id, action (halt|lift), signed_at_ms and signature are required' });
        return;
      }
      res.json(await applyOwnerHalt(deps.db, { agentWalletId, action, signedAtMs, signature }, deps.now?.() ?? Date.now()));
    } catch (error) {
      if (error instanceof OwnerHaltError) {
        res.status(error.status).json({ error: error.reason });
        return;
      }
      console.error('[AgentHalts] request failed:', error);
      res.status(503).json({ error: 'halt_unavailable' });
    }
  });
  return router;
}
