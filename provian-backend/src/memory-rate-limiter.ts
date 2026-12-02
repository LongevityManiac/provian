/**
 * Per-instance fixed-window rate limiter: the fallback whenever Redis is not configured,
 * unreachable, or errors. It applies the same keys, limits and windows as the Redis
 * counter (the same INCRBY-then-compare semantics), so a Redis outage narrows a limit to
 * one instance's view instead of removing it. A limit is never answered "allowed" merely
 * because the shared counter is unavailable.
 *
 * Memory is bounded: at most `maxKeys` live windows. Many keys are chosen by the caller
 * before authentication (a random bearer token, a fresh IPv6 /64), so a full table must
 * never refuse every new key: that would let one flood answer 503 for every client. When
 * the table is full, expired windows are swept, and if it is still full the windows that
 * have used the smallest share of their limit are evicted (oldest first among equals). A
 * flood of fresh keys therefore evicts other single-use keys, and a counter close to its
 * limit, the one a limit exists to hold, is the last to go: an evicted window had used the
 * least of its limit of any window in the table. Reserved keys (the network-wide
 * per-second bucket) are never evicted and are always admitted, in their own bounded space.
 */

export interface RateLimitResult {
  allowed: boolean;
  current: number;
  limit: number;
  retryAfter?: number;
}

/** About 100-200 bytes per live window, so the default bound is a few tens of MB at most. */
export const MEMORY_RATE_LIMIT_MAX_KEYS = 100_000;
/** Live reserved windows; the global bucket uses one key per second with a 2 s window. */
export const MEMORY_RATE_LIMIT_MAX_RESERVED_KEYS = 64;
/** One eviction pass frees this share of the table, so a flood pays for a scan rarely. */
const EVICTION_BATCH_SHARE = 0.05;
const SWEEP_INTERVAL_MS = 1_000;

/** Keys the limiter never evicts: the network-wide bucket every request is charged against. */
export function isReservedRateLimitKey(key: string): boolean {
  return key.startsWith('rl:global:');
}

interface Window { count: number; limit: number; expiresAt: number }

export class MemoryRateLimiter {
  private readonly windows = new Map<string, Window>();
  private readonly reserved = new Map<string, Window>();
  private lastSweep = 0;

  public constructor(
    private readonly maxKeys: number = MEMORY_RATE_LIMIT_MAX_KEYS,
    private readonly now: () => number = Date.now,
    private readonly isReserved: (key: string) => boolean = isReservedRateLimitKey,
    private readonly maxReservedKeys: number = MEMORY_RATE_LIMIT_MAX_RESERVED_KEYS,
  ) {}

  public get size(): number { return this.windows.size + this.reserved.size; }

  public check(key: string, limit: number, windowSeconds: number, cost = 1): RateLimitResult {
    const t = this.now();
    const reserved = this.isReserved(key);
    const table = reserved ? this.reserved : this.windows;
    let window = table.get(key);
    if (window && window.expiresAt <= t) {
      table.delete(key);
      window = undefined;
    }
    if (!window) {
      if (!this.makeRoom(table, reserved, t)) {
        // Only the reserved space can still be full (its keys are never evicted); refuse.
        return { allowed: false, current: 0, limit, retryAfter: windowSeconds };
      }
      window = { count: 0, limit, expiresAt: t + windowSeconds * 1000 };
      table.set(key, window);
    }
    window.limit = limit;
    window.count += cost;
    if (window.count > limit) {
      return { allowed: false, current: window.count, limit, retryAfter: Math.max(1, Math.ceil((window.expiresAt - t) / 1000)) };
    }
    return { allowed: true, current: window.count, limit };
  }

  /** True when the table has room for one more window. */
  private makeRoom(table: Map<string, Window>, reserved: boolean, t: number): boolean {
    const capacity = reserved ? this.maxReservedKeys : this.maxKeys;
    if (table.size < capacity) return true;
    if (reserved) {
      for (const [key, window] of table) if (window.expiresAt <= t) table.delete(key);
      return table.size < capacity;
    }
    this.sweep(t);
    if (table.size < capacity) return true;
    this.evictLeastUsed(Math.max(1, Math.floor(capacity * EVICTION_BATCH_SHARE)), t);
    return table.size < capacity;
  }

  private sweep(t: number): void {
    if (t - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = t;
    for (const [key, window] of this.windows) {
      if (window.expiresAt <= t) this.windows.delete(key);
    }
  }

  /** Evicts expired windows, then those that have used the smallest share of their limit, up to `count`. */
  private evictLeastUsed(count: number, t: number): void {
    const ranked: Array<{ key: string; used: number }> = [];
    for (const [key, window] of this.windows) {
      const used = window.expiresAt <= t ? -1 : (window.limit > 0 ? window.count / window.limit : Number.POSITIVE_INFINITY);
      ranked.push({ key, used });
    }
    ranked.sort((a, b) => a.used - b.used); // stable: oldest first among equals
    for (let i = 0; i < count && i < ranked.length; i++) this.windows.delete(ranked[i].key);
  }
}
