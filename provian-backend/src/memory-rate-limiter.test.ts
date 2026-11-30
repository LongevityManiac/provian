import { MemoryRateLimiter } from './memory-rate-limiter';

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

describe('MemoryRateLimiter', () => {
  it('applies fixed-window INCRBY semantics: the request past the limit is refused with Retry-After', () => {
    const c = clock();
    const limiter = new MemoryRateLimiter(10, c.now);
    expect(limiter.check('k', 2, 60)).toEqual({ allowed: true, current: 1, limit: 2 });
    expect(limiter.check('k', 2, 60)).toEqual({ allowed: true, current: 2, limit: 2 });
    c.advance(15_000);
    expect(limiter.check('k', 2, 60)).toEqual({ allowed: false, current: 3, limit: 2, retryAfter: 45 });
  });

  it('opens a fresh window once the old one expires', () => {
    const c = clock();
    const limiter = new MemoryRateLimiter(10, c.now);
    limiter.check('k', 1, 2);
    expect(limiter.check('k', 1, 2).allowed).toBe(false);
    c.advance(2_000);
    expect(limiter.check('k', 1, 2)).toEqual({ allowed: true, current: 1, limit: 1 });
  });

  it('is bounded: a full table sweeps expired windows, and otherwise refuses a new key instead of evicting a live counter', () => {
    const c = clock();
    const limiter = new MemoryRateLimiter(3, c.now);
    limiter.check('a', 1, 60);
    limiter.check('b', 1, 60);
    limiter.check('short', 5, 1);
    expect(limiter.size).toBe(3);
    // Full of live windows: a new key is refused, and the live counter for 'a' survives.
    expect(limiter.check('new', 100, 60)).toMatchObject({ allowed: false, current: 0 });
    expect(limiter.check('a', 1, 60).allowed).toBe(false);
    // Once a window expires, the sweep frees its slot.
    c.advance(1_500);
    expect(limiter.check('new', 100, 60)).toEqual({ allowed: true, current: 1, limit: 100 });
    expect(limiter.size).toBe(3);
  });
});
