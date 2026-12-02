/**
 * Large JSON bodies are read only for a caller who is authenticated and within its limit.
 *
 * A few routes take bodies far larger than the relay's 220 kB default (the PE meter batch
 * routes, the PE Archive part uploads, Alchemy's address-activity deliveries). Their body
 * parsers run before any route authentication and before the pre-auth rate limiter, so
 * without this gate anyone could make an instance buffer and parse tens of megabytes per
 * request. The gate decides BEFORE a byte of the body is read:
 *
 * 1. A body declared (Content-Length) at or under the default small limit is parsed with
 *    that small limit, exactly as any other route.
 * 2. Anything larger, or of unknown length (chunked), must carry a credential that can be
 *    checked without the body. With none, the request is refused (413) unread. Before the
 *    credential is checked, the caller's transport IP (IPv6 by /64) is charged, so an
 *    anonymous flood cannot turn into unbounded credential lookups.
 * 3. The credential is checked (401/403 when it fails; 503 when the check itself cannot
 *    run), and the resolved principal's large-body bucket is charged (429 past it). A
 *    principal that is only CLAIMED until the body arrives (a body-bound signature) is
 *    bucketed together with its transport IP, so nobody can spend another's allowance.
 * 4. A per-instance slot must be free for the route group (503 with Retry-After when all
 *    are taken), so even an authenticated flood cannot exhaust memory. The slot is held
 *    until the response ends; after a hang-up, until the response ends or the request
 *    deadline has passed (see holdSlotUntilResponseEnds). A hang-up alone does not free
 *    the memory the handler still holds.
 * 5. Only then is the body read, with the route's own maximum enforced while streaming
 *    (with or without a Content-Length), and at no less than the route's minimum receive
 *    rate: a body that trickles in slower is refused (408) and its connection closed, so a
 *    slot cannot be held by sending a few bytes at a time.
 *
 * Full authentication still runs on the route after the body is read, as before; this
 * gate only decides whether reading the body is allowed at all. Every refusal closes the
 * connection so the unread upload is not drained.
 */

import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { IncomingMessage, ServerResponse } from 'http';
import type { RateLimitResult } from './memory-rate-limiter';
import { rateLimitIpKey } from './rate-limit-bucket';
import { REQUEST_DEADLINE_MS, whenResponseEnded } from './instance-health';

/** The relay's default JSON limit: the authenticated ciphertext of a 100 KB logical request. */
export const SMALL_JSON_BODY_LIMIT_BYTES = 220 * 1024;
/** Large bodies one principal may send per minute; HIGH, so it never meters real uploads. */
export const LARGE_BODY_PRINCIPAL_LIMIT_PER_MIN = 60;
/** Large bodies one transport IP (IPv6 by /64) may send per minute. */
export const LARGE_BODY_IP_LIMIT_PER_MIN = 120;

/** A large body must arrive at no less than this average rate once its grace period is over. */
export const LARGE_BODY_MIN_BYTES_PER_SECOND = 16 * 1024;
export const LARGE_BODY_RATE_GRACE_MS = 10_000;

export interface ReceiveRate {
  minBytesPerSecond: number;
  graceMs: number;
  /** How often the rate is checked; one second unless a test needs it faster. */
  checkEveryMs?: number;
}

export type LargeBodyPrecheck =
  | { ok: true; principal: string; verified: boolean }
  | { ok: false; status: number; error: string };

/** A fixed number of concurrent large-body reads on this instance. */
export class LargeBodySlots {
  private inUse = 0;
  public constructor(public readonly capacity: number) {}
  public get active(): number { return this.inUse; }
  /** Returns a release function, or null when every slot is taken. */
  public tryAcquire(): (() => void) | null {
    if (this.inUse >= this.capacity) return null;
    this.inUse++;
    let released = false;
    return () => { if (!released) { released = true; this.inUse--; } };
  }
}

export interface LargeJsonBodyOptions {
  /** The route's own maximum body size, in bytes. */
  limitBytes: number;
  smallLimitBytes?: number;
  /** Checks the request's credential without reading the body. Throws on infrastructure errors. */
  precheck: (req: Request) => Promise<LargeBodyPrecheck>;
  /** True when the request carries the credential this route accepts at all. */
  hasCredential: (req: Request) => boolean;
  slots: LargeBodySlots;
  checkRateLimit: (key: string, limit: number, windowSeconds: number) => Promise<RateLimitResult>;
  /** Raw-body capture shared with the relay's other JSON parsers. */
  verify: (req: IncomingMessage, res: ServerResponse, buf: Buffer) => void;
  /** Bucket name for this route group, e.g. `archive`. */
  bucket: string;
  /** Charge the caller's transport IP before the credential check (off for fixed-address webhooks). */
  chargeIp?: boolean;
  /** The minimum receive rate for a body read under a slot. */
  receiveRate?: ReceiveRate;
  /** How long a slot stays held after a hang-up if the response never ends (the request deadline). */
  hangUpHoldMs?: number;
}

function declaredLength(req: Request): number | null | 'none' {
  const te = req.headers['transfer-encoding'];
  const cl = req.headers['content-length'];
  if (te === undefined) {
    if (cl === undefined) return 'none';
    const n = Number(cl);
    return Number.isSafeInteger(n) && n >= 0 ? (n === 0 ? 'none' : n) : null;
  }
  return null; // chunked: length unknown until read
}

function refuse(res: Response, status: number, error: string, retryAfter?: number): void {
  res.set('Connection', 'close');
  if (retryAfter !== undefined) res.set('Retry-After', String(retryAfter));
  res.status(status).json({ error });
}

export function largeJsonBody(options: LargeJsonBodyOptions): RequestHandler {
  const smallLimit = options.smallLimitBytes ?? SMALL_JSON_BODY_LIMIT_BYTES;
  const small = express.json({ inflate: false, limit: smallLimit, verify: options.verify });
  const large = express.json({ inflate: false, limit: options.limitBytes, verify: options.verify });
  return async function largeBodyGate(req: Request, res: Response, next: NextFunction): Promise<void> {
    // A more specific mount (e.g. /v1/meter/batch/mobile under /v1/meter/batch) already read it.
    if ((req as unknown as { _body?: boolean })._body === true) { next(); return; }
    const length = declaredLength(req);
    if (length === 'none' || (length !== null && length <= smallLimit)) {
      small(req, res, next);
      return;
    }
    if (length !== null && length > options.limitBytes) {
      refuse(res, 413, 'request_entity_too_large');
      return;
    }
    if (!options.hasCredential(req)) {
      refuse(res, 413, 'large_body_requires_authentication');
      return;
    }
    let release: (() => void) | null = null;
    try {
      const ipKey = rateLimitIpKey(req.ip || req.socket.remoteAddress || 'unknown');
      if (options.chargeIp !== false) {
        const ip = await options.checkRateLimit(`rl:large-body-ip:${options.bucket}:${ipKey}`, LARGE_BODY_IP_LIMIT_PER_MIN, 60);
        if (!ip.allowed) { refuse(res, 429, 'Rate limit exceeded. Try again later.', ip.retryAfter || 60); return; }
      }
      const checked = await options.precheck(req);
      if (!checked.ok) { refuse(res, checked.status, checked.error); return; }
      const principalKey = checked.verified ? checked.principal : `${checked.principal}@${ipKey}`;
      const principal = await options.checkRateLimit(`rl:large-body:${options.bucket}:${principalKey}`, LARGE_BODY_PRINCIPAL_LIMIT_PER_MIN, 60);
      if (!principal.allowed) { refuse(res, 429, 'Rate limit exceeded. Try again later.', principal.retryAfter || 60); return; }
      release = options.slots.tryAcquire();
      if (release === null) { refuse(res, 503, 'large_upload_capacity_busy', 5); return; }
    } catch (error) {
      console.error('[LargeBodyGate] credential check unavailable:', error instanceof Error ? error.message : error);
      refuse(res, 503, 'Authentication service temporarily unavailable', 5);
      return;
    }
    holdSlotUntilResponseEnds(res, release, options.hangUpHoldMs ?? REQUEST_DEADLINE_MS);
    enforceReceiveRate(req, res, options.receiveRate ?? { minBytesPerSecond: LARGE_BODY_MIN_BYTES_PER_SECOND, graceMs: LARGE_BODY_RATE_GRACE_MS });
    large(req, res, next);
  };
}

/**
 * Frees the slot when the response ends: the handler has answered and is done with the body.
 * A client that hangs up first does not free it, and neither does a handler's promise settling:
 * work the handler started without awaiting (an auth helper holding `next`) may still pass the
 * request, and its parsed body, on to the next handler. After a hang-up the slot is freed when
 * the response ends or `hangUpHoldMs` later, whichever is first. The hold is the request
 * deadline, which started no later than the hang-up, so by then any handler still running has
 * retired the process and nothing can still hold the body.
 */
function holdSlotUntilResponseEnds(res: Response, release: () => void, hangUpHoldMs: number): void {
  let fallback: NodeJS.Timeout | undefined;
  whenResponseEnded(res, () => {
    if (fallback) clearTimeout(fallback);
    release();
  });
  res.once('close', () => {
    if (res.writableEnded) return;
    fallback = setTimeout(release, hangUpHoldMs);
    fallback.unref();
  });
}

/**
 * Refuses a body that arrives slower than the minimum rate. Counts the bytes the socket has
 * read, so the body parser's own reading is untouched.
 */
function enforceReceiveRate(req: Request, res: Response, rate: ReceiveRate): void {
  const socket = req.socket;
  if (req.complete || !socket) return;
  const startedAt = Date.now();
  const startBytes = socket.bytesRead;
  const timer = setInterval(() => {
    if (req.complete) { stop(); return; }
    const overGrace = Date.now() - startedAt - rate.graceMs;
    if (overGrace <= 0) return;
    if (socket.bytesRead - startBytes >= (rate.minBytesPerSecond * overGrace) / 1000) return;
    stop();
    if (!res.headersSent) {
      res.set('Connection', 'close');
      res.status(408).json({ error: 'request_body_too_slow' });
    }
    req.destroy();
  }, rate.checkEveryMs ?? 1_000);
  timer.unref();
  const stop = (): void => { clearInterval(timer); };
  req.once('end', stop);
  req.once('aborted', stop);
  res.once('close', stop);
  res.once('finish', stop);
}
