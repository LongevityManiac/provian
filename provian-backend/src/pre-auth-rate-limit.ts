/**
 * The pre-auth rate limiter mounted on `/v1` and `/api` (server.ts names it
 * `redisRateLimitMiddleware`).
 *
 * Charge order matters. The per-client buckets (transport IP, keyed by /64 for IPv6, plus
 * the api-key or session-token bucket; see selectPreAuthRateBuckets) are charged FIRST and
 * the shared global bucket LAST, so a request one client is already refused for never
 * consumes global capacity: one client can take at most its own per-IP share of the
 * global bucket and cannot exhaust it for everyone else.
 *
 * Runs BEFORE authentication, so no bucket is keyed on a claimed, unverified identity.
 * The counters come from RedisCache.checkRateLimit, which falls back to a per-instance
 * in-memory limiter with the same limits when Redis is down; an unexpected error answers
 * 503 rather than letting the request through.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { selectPreAuthRateBuckets } from './rate-limit-bucket';
import type { RateLimitResult } from './memory-rate-limiter';

/** Network-wide ceiling: 500 requests per second (a fresh key per epoch second, 2 s TTL). */
export const GLOBAL_RATE_LIMIT_PER_SECOND = 500;

export interface PreAuthRateLimitDeps {
  checkRateLimit: (key: string, limit: number, windowSeconds: number) => Promise<RateLimitResult>;
  bumpOpsCounter: (name: string) => void;
  now?: () => number;
}

export function createPreAuthRateLimitMiddleware(deps: PreAuthRateLimitDeps): RequestHandler {
  const now = deps.now ?? Date.now;
  return async function preAuthRateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const buckets = selectPreAuthRateBuckets({
        method: req.method,
        originalUrl: req.originalUrl,
        authHeader: req.headers.authorization,
        clientIp,
      });
      for (const bucket of buckets) {
        // Per-bucket-prefix attribution for the ops console: the bucket KIND from
        // `rl:<prefix>:...`, never the identity tail.
        const bucketPrefix = bucket.key.split(':')[1] || 'unknown';
        const result = await deps.checkRateLimit(bucket.key, bucket.limit, 60);
        if (!result.allowed) {
          res.set('Retry-After', String(result.retryAfter || 60));
          deps.bumpOpsCounter('ratelimit.429');
          deps.bumpOpsCounter(`ratelimit.429.${bucketPrefix}`);
          res.status(429).json({ error: 'Rate limit exceeded. Try again later.' });
          return;
        }
        deps.bumpOpsCounter(`ratelimit.allowed.${bucketPrefix}`);
      }

      const epochSecond = Math.floor(now() / 1000);
      const globalResult = await deps.checkRateLimit(`rl:global:${epochSecond}`, GLOBAL_RATE_LIMIT_PER_SECOND, 2);
      if (!globalResult.allowed) {
        res.set('Retry-After', String(globalResult.retryAfter || 1));
        res.status(503).json({ error: 'Server at capacity. Try again shortly.' });
        return;
      }
      next();
    } catch (error) {
      console.error('[RateLimit] Middleware error:', error);
      res.set('Retry-After', '5');
      res.status(503).json({ error: 'rate_limit_unavailable' });
    }
  };
}
