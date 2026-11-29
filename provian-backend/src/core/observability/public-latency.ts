/**
 * Latency of the requests people and agents wait on, as a fixed-bucket histogram in the ops
 * counters (`http.public_latency.le_<ms>`). Internal routes (`/v1/internal/`: scheduler jobs,
 * queue tasks, settlement runs) are excluded: they run for seconds by design, every few minutes,
 * and in Cloud Run's request_latencies they alone set the service p99. The hot path is one
 * in-memory bump on response finish; the counters flush on their own timer.
 *
 * A public request over 2 s also counts into `http.public_slow`, and into
 * `http.public_slow.during_job` when an internal request was running on this instance at any
 * point while it ran (already running when it arrived, or started before it finished). That
 * tells the operator whether slow public requests are contention with scheduled jobs.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { bumpOpsCounter } from './ops-counters';

/** Upper bounds in milliseconds. A reader takes the bound of the bucket holding the percentile. */
export const PUBLIC_LATENCY_BUCKETS_MS = [100, 250, 500, 1000, 2000, 5000, 10000, 30000] as const;
export const PUBLIC_LATENCY_COUNTER_PREFIX = 'http.public_latency.le_';
/** A public request slower than this is "slow" for the scheduled-job overlap count. */
export const PUBLIC_SLOW_THRESHOLD_MS = 2000;
export const PUBLIC_SLOW_COUNTER = 'http.public_slow';
export const PUBLIC_SLOW_DURING_JOB_COUNTER = 'http.public_slow.during_job';

export function isInternalRoute(path: string): boolean {
  return path === '/v1/internal' || path.startsWith('/v1/internal/');
}

export function publicLatencyBucket(elapsedMs: number): string {
  for (const bound of PUBLIC_LATENCY_BUCKETS_MS) if (elapsedMs <= bound) return `${PUBLIC_LATENCY_COUNTER_PREFIX}${bound}`;
  return `${PUBLIC_LATENCY_COUNTER_PREFIX}inf`;
}

export function publicLatencyMiddleware(
  bump: (key: string) => void = bumpOpsCounter,
  clock: () => bigint = process.hrtime.bigint,
): RequestHandler {
  // Per instance: internal requests running now, and how many have ever started. A public
  // request overlapped a job if one was running when it arrived or one started before it ended.
  let internalInFlight = 0;
  let internalStarts = 0;
  return (req: Request, res: Response, next: NextFunction): void => {
    if (isInternalRoute(req.path)) {
      internalInFlight += 1;
      internalStarts += 1;
      let ended = false;
      const end = (): void => { if (!ended) { ended = true; internalInFlight -= 1; } };
      res.on('finish', end);
      res.on('close', end);
      next();
      return;
    }
    const started = clock();
    const jobRunningAtStart = internalInFlight > 0;
    const startsBefore = internalStarts;
    res.on('finish', () => {
      const elapsedMs = Number(clock() - started) / 1e6;
      bump(publicLatencyBucket(elapsedMs));
      if (elapsedMs > PUBLIC_SLOW_THRESHOLD_MS) {
        bump(PUBLIC_SLOW_COUNTER);
        if (jobRunningAtStart || internalStarts !== startsBefore) bump(PUBLIC_SLOW_DURING_JOB_COUNTER);
      }
    });
    next();
  };
}
