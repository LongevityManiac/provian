import { EventEmitter } from 'events';
import type { Request, Response } from 'express';
import { publicLatencyMiddleware, publicLatencyBucket, isInternalRoute, PUBLIC_LATENCY_BUCKETS_MS, PUBLIC_SLOW_COUNTER, PUBLIC_SLOW_DURING_JOB_COUNTER } from './public-latency';

function run(path: string, elapsedMs: number): string[] {
  const bumps: string[] = [];
  let now = 1_000_000_000n;
  const res = new EventEmitter() as unknown as Response;
  const next = jest.fn();
  publicLatencyMiddleware(key => bumps.push(key), () => now)({ path } as Request, res, next);
  expect(next).toHaveBeenCalledTimes(1);
  now += BigInt(Math.round(elapsedMs * 1e6));
  (res as unknown as EventEmitter).emit('finish');
  return bumps;
}

it('counts a public request into the bucket holding its latency', () => {
  expect(run('/v1/agent/wallet/abc', 40)).toEqual(['http.public_latency.le_100']);
  expect(run('/v1/witnesses/github/webhook', 2001)).toEqual(['http.public_latency.le_5000', 'http.public_slow']);
  expect(run('/v1/archive/pay', 45_000)).toEqual(['http.public_latency.le_inf', 'http.public_slow']);
  // At exactly 2 s a request is not slow.
  expect(run('/v1/agent/wallet/abc', 2000)).toEqual(['http.public_latency.le_2000']);
});

it('leaves scheduler, task and settlement routes out of the public histogram', () => {
  for (const path of ['/v1/internal/scheduler/chain-record-discovery', '/v1/internal/tasks/github', '/v1/internal/settlement/pvt9-run', '/v1/internal']) {
    expect(isInternalRoute(path)).toBe(true);
    expect(run(path, 20_000)).toEqual([]);
  }
  // A public route whose name merely contains "internal" is still measured.
  expect(isInternalRoute('/v1/internalize')).toBe(false);
  expect(run('/v1/internalize', 20_000)).toEqual(['http.public_latency.le_30000', 'http.public_slow']);
});

it('bucket bounds are inclusive and every bound is reachable', () => {
  for (const bound of PUBLIC_LATENCY_BUCKETS_MS) {
    expect(publicLatencyBucket(bound)).toBe(`http.public_latency.le_${bound}`);
  }
  expect(publicLatencyBucket(30_000.5)).toBe('http.public_latency.le_inf');
});

/** One instance's middleware, driven request by request on a shared clock. */
function instance() {
  const bumps: string[] = [];
  let now = 1_000_000_000n;
  const middleware = publicLatencyMiddleware(key => bumps.push(key), () => now);
  const start = (path: string) => {
    const res = new EventEmitter();
    middleware({ path } as Request, res as unknown as Response, jest.fn());
    return res;
  };
  const advance = (ms: number) => { now += BigInt(ms * 1e6); };
  const slowDuringJob = () => bumps.filter(k => k === PUBLIC_SLOW_DURING_JOB_COUNTER).length;
  const slow = () => bumps.filter(k => k === PUBLIC_SLOW_COUNTER).length;
  return { start, advance, slow, slowDuringJob };
}

describe('slow public requests during a scheduled job on the same instance', () => {
  it('counts a slow public request that arrived while a job was running', () => {
    const i = instance();
    const job = i.start('/v1/internal/scheduler/chain-record-discovery');
    const pub = i.start('/v1/agent/wallet/abc');
    i.advance(3000);
    pub.emit('finish');
    job.emit('finish');
    expect([i.slow(), i.slowDuringJob()]).toEqual([1, 1]);
  });

  it('counts a slow public request when a job started before it finished, even if the job ended first', () => {
    const i = instance();
    const pub = i.start('/v1/agent/wallet/abc');
    i.advance(500);
    const job = i.start('/v1/internal/tasks/github');
    i.advance(500);
    job.emit('finish');
    i.advance(2000);
    pub.emit('finish');
    expect([i.slow(), i.slowDuringJob()]).toEqual([1, 1]);
  });

  it('RED: a slow public request with no job running is slow but not during a job', () => {
    const i = instance();
    const job = i.start('/v1/internal/scheduler/outbound-usdc');
    job.emit('finish');
    job.emit('close'); // finish then close ends a job once, never twice
    const pub = i.start('/v1/agent/wallet/abc');
    i.advance(3000);
    pub.emit('finish');
    expect([i.slow(), i.slowDuringJob()]).toEqual([1, 0]);
  });

  it('RED: an aborted job (close without finish) stops counting as running', () => {
    const i = instance();
    i.start('/v1/internal/scheduler/outbound-usdc').emit('close');
    const pub = i.start('/v1/agent/wallet/abc');
    i.advance(3000);
    pub.emit('finish');
    expect(i.slowDuringJob()).toBe(0);
  });

  it('RED: a fast public request during a job is counted nowhere but the histogram', () => {
    const i = instance();
    i.start('/v1/internal/scheduler/chain-record-discovery');
    const pub = i.start('/v1/agent/wallet/abc');
    i.advance(1500);
    pub.emit('finish');
    expect([i.slow(), i.slowDuringJob()]).toEqual([0, 0]);
  });

  it('RED: another instance\'s job does not count', () => {
    const a = instance();
    const b = instance();
    a.start('/v1/internal/scheduler/chain-record-discovery');
    const pub = b.start('/v1/agent/wallet/abc');
    b.advance(3000);
    pub.emit('finish');
    expect([b.slow(), b.slowDuringJob()]).toEqual([1, 0]);
  });
});
