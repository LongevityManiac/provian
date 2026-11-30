import type { NextFunction, Request, Response } from 'express';
import { MemoryRateLimiter } from './memory-rate-limiter';
import { createPreAuthRateLimitMiddleware, GLOBAL_RATE_LIMIT_PER_SECOND } from './pre-auth-rate-limit';
import { PRE_AUTH_IP_RATE_LIMIT_PER_MIN } from './rate-limit-bucket';

type Outcome = number | 'next';

function harness() {
  let t = 1_800_000_000_000;
  const limiter = new MemoryRateLimiter(100_000, () => t);
  const charged = new Map<string, number>();
  const checkRateLimit = jest.fn(async (key: string, limit: number, windowSeconds: number) => {
    charged.set(key, (charged.get(key) ?? 0) + 1);
    return limiter.check(key, limit, windowSeconds);
  });
  const middleware = createPreAuthRateLimitMiddleware({ checkRateLimit, bumpOpsCounter: () => {}, now: () => t });
  const send = async (ip: string, authorization?: string): Promise<Outcome> => {
    let outcome: Outcome = 'next';
    const res = {
      set: () => res,
      status: (code: number) => { outcome = code; return res; },
      json: () => res,
    } as unknown as Response;
    const req = { ip, method: 'GET', originalUrl: '/v1/pvt/accrual', headers: { authorization }, socket: {} } as unknown as Request;
    await middleware(req, res, (() => {}) as NextFunction);
    return outcome;
  };
  return { send, charged, checkRateLimit, advance: (ms: number) => { t += ms; }, second: () => Math.floor(t / 1000) };
}

describe('pre-auth limiter charge order', () => {
  it('RED: a client refused by its per-IP bucket consumes no global capacity, so it cannot crowd out others', async () => {
    const h = harness();
    const attacker = '198.51.100.7';
    // Spend the attacker's per-minute allowance across several seconds (never filling a global second).
    for (let sent = 0; sent < PRE_AUTH_IP_RATE_LIMIT_PER_MIN; sent++) {
      if (sent % 400 === 0) h.advance(1_000);
      expect(await h.send(attacker)).toBe('next');
    }
    // In one fresh second the attacker now floods well past the global ceiling.
    h.advance(1_000);
    for (let i = 0; i < GLOBAL_RATE_LIMIT_PER_SECOND * 2; i++) expect(await h.send(attacker)).toBe(429);
    expect(h.charged.get(`rl:global:${h.second()}`) ?? 0).toBe(0);
    // Another client in that same second is admitted.
    expect(await h.send('203.0.113.20')).toBe('next');
  });

  it('negative control: the global ceiling still refuses with 503 once distinct clients fill a second', async () => {
    const h = harness();
    for (let i = 0; i < GLOBAL_RATE_LIMIT_PER_SECOND; i++) expect(await h.send(`10.0.${i >> 8}.${i & 255}`)).toBe('next');
    expect(await h.send('10.9.9.9')).toBe(503);
  });

  it('a credential bucket refusal also leaves the global bucket untouched', async () => {
    const h = harness();
    const session = 'Bearer opaque-session-token';
    for (let i = 0; i < 120; i++) expect(await h.send(`192.0.2.${i % 200}`, session)).toBe('next');
    const before = h.charged.get(`rl:global:${h.second()}`);
    expect(await h.send('192.0.2.250', session)).toBe(429);
    expect(h.charged.get(`rl:global:${h.second()}`)).toBe(before);
  });

  it('an unexpected limiter error answers 503 and never lets the request through', async () => {
    const res = { set: jest.fn(), status: jest.fn(), json: jest.fn() };
    res.set.mockReturnValue(res); res.status.mockReturnValue(res);
    const next = jest.fn();
    const middleware = createPreAuthRateLimitMiddleware({
      checkRateLimit: async () => { throw new Error('boom'); },
      bumpOpsCounter: () => {},
    });
    await middleware({ ip: '203.0.113.1', method: 'GET', originalUrl: '/v1/x', headers: {}, socket: {} } as unknown as Request,
      res as unknown as Response, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
  });

  it('RED: with no Redis the limiter still refuses (end to end through RedisCache), never failing open', async () => {
    jest.useFakeTimers({ now: 1_800_000_000_000 });
    try {
      const { RedisCache } = await import('./cache');
      const cache = new RedisCache(); // no Redis configured
      const middleware = createPreAuthRateLimitMiddleware({
        checkRateLimit: (key, limit, windowSeconds) => cache.checkRateLimit(key, limit, windowSeconds),
        bumpOpsCounter: () => {},
      });
      const send = async (ip: string): Promise<Outcome> => {
        let outcome: Outcome = 'next';
        const res = { set: () => res, status: (c: number) => { outcome = c; return res; }, json: () => res } as unknown as Response;
        await middleware({ ip, method: 'GET', originalUrl: '/v1/x', headers: {}, socket: {} } as unknown as Request, res, (() => {}) as NextFunction);
        return outcome;
      };
      // One IPv6 client rotating addresses inside its /64, spread over seconds so only its own bucket binds.
      for (let i = 0; i < PRE_AUTH_IP_RATE_LIMIT_PER_MIN; i++) {
        if (i % 400 === 0) jest.advanceTimersByTime(1_000);
        expect(await send(`2001:db8:5:6::${(i + 1).toString(16)}`)).toBe('next');
      }
      expect(await send('2001:db8:5:6:ffff::1')).toBe(429);
      expect(await send('2001:db8:5:7::1')).toBe('next');
    } finally {
      jest.useRealTimers();
    }
  });
});
