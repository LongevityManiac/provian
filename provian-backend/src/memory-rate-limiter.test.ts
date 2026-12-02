import { MemoryRateLimiter, isReservedRateLimitKey } from './memory-rate-limiter';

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

  it('is bounded: a full table sweeps expired windows first', () => {
    const c = clock();
    const limiter = new MemoryRateLimiter(3, c.now);
    limiter.check('a', 1, 60);
    limiter.check('b', 1, 60);
    limiter.check('short', 5, 1);
    c.advance(1_500);
    expect(limiter.check('new', 100, 60)).toEqual({ allowed: true, current: 1, limit: 100 });
    expect(limiter.size).toBe(3);
    // The expired window went, not a live counter: 'a' is still at its limit.
    expect(limiter.check('a', 1, 60).allowed).toBe(false);
  });

  it('a flood of fresh pre-auth keys never denies the global bucket or a new client', () => {
    const c = clock();
    const limiter = new MemoryRateLimiter(1_000, c.now);
    for (let i = 0; i < 5_000; i++) {
      limiter.check(`rl:session:${i.toString(16).padStart(32, '0')}`, 120, 60);
      limiter.check(`rl:ip:2001:db8:${i.toString(16)}:0::/64`, 3000, 60);
    }
    expect(limiter.size).toBeLessThanOrEqual(1_000);
    expect(limiter.check(`rl:global:${Math.floor(c.now() / 1000)}`, 500, 2)).toMatchObject({ allowed: true, current: 1 });
    expect(limiter.check('rl:ip:203.0.113.7', 3000, 60)).toMatchObject({ allowed: true, current: 1 });
    expect(limiter.size).toBeLessThanOrEqual(1_000 + 1);
  });

  it('a counter at its limit survives the flood; the flood evicts its own single-use keys', () => {
    const c = clock();
    const limiter = new MemoryRateLimiter(100, c.now);
    for (let i = 0; i < 5; i++) limiter.check('rl:login:victim', 5, 900);
    expect(limiter.check('rl:login:victim', 5, 900).allowed).toBe(false);
    for (let i = 0; i < 10_000; i++) limiter.check(`rl:session:${i}`, 120, 60);
    // Still refused: the flood could not reset the counter it is meant to bound.
    expect(limiter.check('rl:login:victim', 5, 900)).toMatchObject({ allowed: false });
  });

  it('negative control: when every other window has used more of its limit, the least-used one is evicted', () => {
    // Eviction is real and ordered by the share of the limit used, so the survival above is
    // the ordering at work, not a table that never evicts.
    const c = clock();
    const limiter = new MemoryRateLimiter(100, c.now);
    limiter.check('rl:light', 1000, 60); // 0.1% of its limit
    for (let i = 0; i < 99; i++) { limiter.check(`rl:heavy:${i}`, 2, 60); }
    limiter.check('rl:newcomer', 10, 60);
    expect(limiter.check('rl:light', 1000, 60)).toMatchObject({ allowed: true, current: 1 });
    expect(limiter.check('rl:heavy:98', 2, 60)).toMatchObject({ allowed: true, current: 2 });
  });

  it('reserved keys live in their own bounded space and are never evicted', () => {
    const c = clock();
    expect(isReservedRateLimitKey('rl:global:1700000000')).toBe(true);
    expect(isReservedRateLimitKey('rl:ip:1.2.3.4')).toBe(false);
    const limiter = new MemoryRateLimiter(10, c.now, isReservedRateLimitKey, 2);
    limiter.check('rl:global:1', 500, 2);
    limiter.check('rl:global:2', 500, 2);
    for (let i = 0; i < 100; i++) limiter.check(`rl:session:${i}`, 120, 60);
    expect(limiter.check('rl:global:1', 500, 2)).toMatchObject({ allowed: true, current: 2 });
    // A third live reserved key exceeds the reserved bound and is refused (fail closed) ...
    expect(limiter.check('rl:global:3', 500, 2)).toMatchObject({ allowed: false, current: 0 });
    // ... until the oldest reserved window expires.
    c.advance(2_000);
    expect(limiter.check('rl:global:3', 500, 2)).toMatchObject({ allowed: true, current: 1 });
  });
});
