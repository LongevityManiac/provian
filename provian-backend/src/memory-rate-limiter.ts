/**
 * Per-instance fixed-window rate limiter: the fallback whenever Redis is not configured,
 * unreachable, or errors. It applies the same keys, limits and windows as the Redis
 * counter (the same INCRBY-then-compare semantics), so a Redis outage narrows a limit to
 * one instance's view instead of removing it. A limit is never answered "allowed" merely
 * because the shared counter is unavailable.
 *
 * Memory is bounded: at most `maxKeys` live windows. Expired windows are swept when the
 * table is full; if it is still full, a NEW key is refused rather than evicting a live
 * counter (evicting would let a flood of distinct keys reset the counters it is meant
 * to bound).
 */

export interface RateLimitResult {
  allowed: boolean;
  current: number;
  limit: number;
  retryAfter?: number;
}

/** About 100-200 bytes per live window, so the default bound is a few tens of MB at most. */
export const MEMORY_RATE_LIMIT_MAX_KEYS = 100_000;
const SWEEP_INTERVAL_MS = 1_000;

export class MemoryRateLimiter {
  private readonly windows = new Map<string, { count: number; expiresAt: number }>();
  private lastSweep = 0;

  public constructor(
    private readonly maxKeys: number = MEMORY_RATE_LIMIT_MAX_KEYS,
    private readonly now: () => number = Date.now,
  ) {}

  public get size(): number { return this.windows.size; }

  public check(key: string, limit: number, windowSeconds: number, cost = 1): RateLimitResult {
    const t = this.now();
    let window = this.windows.get(key);
    if (window && window.expiresAt <= t) {
      this.windows.delete(key);
      window = undefined;
    }
    if (!window) {
      if (this.windows.size >= this.maxKeys) this.sweep(t);
      if (this.windows.size >= this.maxKeys) {
        return { allowed: false, current: 0, limit, retryAfter: windowSeconds };
      }
      window = { count: 0, expiresAt: t + windowSeconds * 1000 };
      this.windows.set(key, window);
    }
    window.count += cost;
    if (window.count > limit) {
      return { allowed: false, current: window.count, limit, retryAfter: Math.max(1, Math.ceil((window.expiresAt - t) / 1000)) };
    }
    return { allowed: true, current: window.count, limit };
  }

  private sweep(t: number): void {
    if (t - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = t;
    for (const [key, window] of this.windows) {
      if (window.expiresAt <= t) this.windows.delete(key);
    }
  }
}
