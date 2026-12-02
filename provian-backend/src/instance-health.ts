import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Readable } from 'stream';

export const FIRESTORE_PROBE_DEADLINE_MS = 4_000;
export const REQUEST_DEADLINE_MS = 180_000;
export const SCHEDULED_REQUEST_DEADLINE_MS = 1_200_000;
export const BODY_DEADLINE_MS = 180_000;

/** An incomplete upload may close its own socket, never retire unrelated work. */
export function bodyDeadline(deadlineMs = BODY_DEADLINE_MS): RequestHandler {
  return (req, res, next) => {
    if (!req.complete) {
      const timer = setTimeout(() => {
        if (!res.headersSent) res.status(408).json({ error: 'request_body_deadline_exceeded' });
        req.destroy();
      }, deadlineMs);
      timer.unref();
      const clear = (): void => { clearTimeout(timer); };
      req.once('end', clear);
      req.once('aborted', clear);
      res.once('finish', clear);
    }
    next();
  };
}

/** A failed dependency check retires this process; only a fresh instance can recover. */
export class InstanceHealth {
  private failed = false;
  private checking: Promise<boolean> | undefined;
  public started = false;

  public constructor(private readonly roundTrip: () => Promise<unknown>) {}

  public get healthy(): boolean { return !this.failed; }

  public async check(): Promise<boolean> {
    if (this.failed) return false;
    if (this.checking) return this.checking;
    this.checking = this.probe();
    try { return await this.checking; }
    finally { this.checking = undefined; }
  }

  private async probe(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(this.roundTrip),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('firestore_probe_deadline')), FIRESTORE_PROBE_DEADLINE_MS);
        }),
      ]);
      return true;
    } catch {
      this.failed = true;
      console.error('[instance-health] Firestore check failed; instance retired');
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public readonly startup: RequestHandler = (_req, res) => {
    res.status(this.started && this.healthy ? 200 : 503).json({ status: this.started && this.healthy ? 'ok' : 'unavailable' });
  };

  public readonly liveness: RequestHandler = async (_req, res) => {
    const ok = this.started && await this.check();
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'unavailable' });
  };

  public readonly admit: RequestHandler = (_req, res, next) => {
    if (!this.started || !this.healthy) {
      res.setHeader('Retry-After', '5');
      res.status(503).json({ error: 'instance_unavailable' });
      return;
    }
    next();
  };
}

interface ResponseLifecycle {
  /** The response was ended (end() called, or 'finish' / a 'close' after end()). */
  ended: boolean;
  /** The connection closed before the response was ended: the client is gone. */
  clientGone: boolean;
  /** The route handler's promise settled without passing the request on with next(). */
  settled: boolean;
  done: boolean;
  readonly listeners: Array<() => void>;
}

const lifecycles = new WeakMap<object, ResponseLifecycle>();
const deadlineReleases = new WeakMap<object, () => void>();

function settle(lifecycle: ResponseLifecycle): void {
  if (lifecycle.done) return;
  if (!lifecycle.ended && !(lifecycle.clientGone && lifecycle.settled)) return;
  lifecycle.done = true;
  for (const listener of lifecycle.listeners.splice(0)) listener();
}

function lifecycleOf(res: Response): ResponseLifecycle {
  const existing = lifecycles.get(res);
  if (existing) return existing;
  const lifecycle: ResponseLifecycle = { ended: false, clientGone: false, settled: false, done: false, listeners: [] };
  lifecycles.set(res, lifecycle);
  res.once('finish', () => { lifecycle.ended = true; settle(lifecycle); });
  // Node never emits 'finish' once the client has closed the socket, so a handler that
  // completes after a hang-up is recognized by its own end() call or by its settled promise.
  res.once('close', () => {
    if (res.writableEnded) lifecycle.ended = true;
    else lifecycle.clientGone = true;
    settle(lifecycle);
  });
  const end = res.end as unknown as (...args: unknown[]) => Response;
  if (typeof end === 'function') {
    res.end = function endAndSettle(this: Response, ...args: unknown[]): Response {
      lifecycle.ended = true;
      settle(lifecycle);
      return end.apply(this, args);
    } as unknown as Response['end'];
  }
  return lifecycle;
}

/**
 * Runs `listener` once the request's handler is done with it: when the response is ended,
 * or, after the client has hung up, when the route handler's promise has settled. A client
 * that disconnects while its handler is still running does not count: the handler may
 * still be working, and holds whatever it read.
 */
export function whenHandlerDone(res: Response, listener: () => void): void {
  const lifecycle = lifecycleOf(res);
  if (lifecycle.done) listener();
  else lifecycle.listeners.push(listener);
}

/** Records that the route handler's promise settled without passing the request on. */
export function markHandlerSettled(res: Response): void {
  const lifecycle = lifecycleOf(res);
  lifecycle.settled = true;
  settle(lifecycle);
}

/**
 * Releases the process-retirement deadline for a response that has taken over its own bounded
 * lifetime (a streamed download that cuts off a reader making no progress). Only for a
 * response whose remaining work cannot hang without being cut off by its own watchdog.
 */
export function releaseRequestDeadline(res: Response): void {
  deadlineReleases.get(res)?.();
}

type LayerHandler = (...args: unknown[]) => unknown;
interface ExpressLayerPrototype {
  handle_request: (this: { handle: LayerHandler }, req: Request, res: Response, next: NextFunction) => unknown;
  handle_error: (this: { handle: LayerHandler }, error: unknown, req: Request, res: Response, next: NextFunction) => unknown;
}
const SETTLEMENT_INSTALLED = Symbol.for('provian.handlerSettlement');

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * Runs one Express layer and follows the promise an async handler returns. Express 4
 * ignores that promise, so a handler that rejects before responding would leave its
 * request open until the deadline retired the whole instance. Here a rejection before
 * any response is passed to the error handlers (as Express 5 does), a rejection after a
 * partial response closes that response, and a handler whose promise settles without
 * passing the request on is recorded as finished, so a client that has hung up is not
 * waited on.
 */
function runLayer(res: Response, next: NextFunction, call: (next: NextFunction) => unknown): void {
  let passedOn = false;
  const forward: NextFunction = ((...args: unknown[]) => {
    passedOn = true;
    // A middleware may pass the request on after its own promise settled (a body parser's
    // callback): from here the next layer owns the request, so it is not finished.
    const lifecycle = lifecycles.get(res);
    if (lifecycle) lifecycle.settled = false;
    return (next as unknown as (...a: unknown[]) => unknown)(...args);
  }) as unknown as NextFunction;
  // A falsy or 'route' rejection value would read to next() as "carry on": never let a
  // failure pass the request on as if it had succeeded.
  const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(`route handler failed: ${String(error)}`));
  let returned: unknown;
  try {
    returned = call(forward);
  } catch (error) {
    forward(asError(error));
    return;
  }
  if (!isPromiseLike(returned)) return;
  returned.then(() => {
    if (!passedOn) markHandlerSettled(res);
  }, (error: unknown) => {
    console.error('[request] route handler rejected:', error instanceof Error ? error.message : error);
    if (passedOn) return;
    if (!res.headersSent && !res.writableEnded) { forward(asError(error)); return; }
    if (!res.writableEnded) res.destroy();
    markHandlerSettled(res);
  });
}

/**
 * Makes every Express layer follow its handler's promise (see runLayer). Installed once
 * per process by requestDeadline(); returns false when the router's layer is not the
 * Express 4 shape this wraps, which the deadline tests treat as a failure.
 */
export function installHandlerSettlement(): boolean {
  let layer: { prototype: ExpressLayerPrototype & { [SETTLEMENT_INSTALLED]?: true } };
  try {
    layer = require('express/lib/router/layer') as typeof layer;
  } catch {
    return false;
  }
  const proto = layer.prototype;
  if (proto[SETTLEMENT_INSTALLED]) return true;
  if (typeof proto.handle_request !== 'function' || typeof proto.handle_error !== 'function') return false;
  proto.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) { next(); return; }
    runLayer(res, next, (forward) => fn(req, res, forward));
  };
  proto.handle_error = function handleError(error, req, res, next) {
    const fn = this.handle;
    if (fn.length !== 4) { next(error); return; }
    runLayer(res, next, (forward) => fn(error, req, res, forward));
  };
  proto[SETTLEMENT_INSTALLED] = true;
  return true;
}

/**
 * Cloud Run's timeout only disconnects the caller. A response-only timer would
 * leave the handler free to write later. End this process synchronously instead;
 * durable outboxes and idempotency keys are the existing crash-recovery boundary.
 * The 503 is best effort: the platform may report a disconnected container as 502.
 *
 * The deadline is cleared when the handler is done (see whenHandlerDone): when it ends
 * its response, or, once the client has hung up, when its promise settles. A client
 * hanging up can never be what retires the instance; only a handler still running at
 * the deadline can.
 */
export function requestDeadline(
  terminate: () => never = () => process.exit(1),
  deadlineMs?: number,
): RequestHandler {
  if (!installHandlerSettlement()) {
    console.error('[request-deadline] could not follow route handler promises; hung-up clients are not recognized');
  }
  return (req, res, next) => {
    const routePath = req.path.toLowerCase(); // Express's static routes are case-insensitive.
    const scheduled = routePath.startsWith('/v1/internal/scheduler/')
      || routePath.startsWith('/v1/internal/settlement/')
      || /^\/v1\/internal\/tasks\/github\/?$/.test(routePath);
    const timer = setTimeout(() => {
      console.error('[request-deadline] terminating overdue instance', req.method, req.path);
      try {
        if (!res.headersSent) res.status(503).json({ error: 'request_deadline_exceeded' });
      } finally {
        terminate();
      }
    }, deadlineMs ?? (scheduled ? SCHEDULED_REQUEST_DEADLINE_MS : REQUEST_DEADLINE_MS));
    timer.unref();
    const clear = (): void => { clearTimeout(timer); };
    deadlineReleases.set(res, clear);
    whenHandlerDone(res, clear);
    next();
  };
}

/** A streamed download must deliver at least this much per window, or it is cut off. */
export const STREAM_PROGRESS_WINDOW_MS = 30_000;
export const STREAM_MIN_BYTES_PER_WINDOW = 128 * 1024;

/**
 * Pipes a long download to the client without the process-retirement deadline: a slow
 * reader that keeps taking data is served as long as it keeps up the minimum rate, and a
 * download that delivers less than the minimum in a window (a stalled reader or a stalled
 * source) is cut off on its own connection. No other request is affected.
 */
export function pipeWithProgressDeadline(
  source: Readable,
  res: Response,
  windowMs = STREAM_PROGRESS_WINDOW_MS,
  minBytesPerWindow = STREAM_MIN_BYTES_PER_WINDOW,
): void {
  releaseRequestDeadline(res);
  let delivered = 0;
  let atLastCheck = 0;
  const watchdog = setInterval(() => {
    if (delivered - atLastCheck < minBytesPerWindow) {
      console.warn('[stream] download below the minimum rate; closing its connection');
      stop();
      source.destroy();
      res.destroy();
      return;
    }
    atLastCheck = delivered;
  }, windowMs);
  watchdog.unref();
  const stop = (): void => { clearInterval(watchdog); };
  res.once('close', stop);
  res.once('finish', stop);
  source.on('data', (chunk: Buffer | string) => { delivered += chunk.length; });
  source.pipe(res);
}
