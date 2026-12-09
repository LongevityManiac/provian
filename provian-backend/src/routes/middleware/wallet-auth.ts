import { observeActorSession } from '../../core/jurisdiction/mint-compliance';
import {openPrivateAuthenticatedRequest} from '../../core/meter/private-pricing';
/**
 * Wallet Auth Token Verifier
 *
 * Shared by the canonical authenticate() / authenticateDual() middleware in
 * server.ts and by the PVT router's authenticatePVTDual middleware. Verifies
 * v2 request-bound HMAC tokens. v1 (legacy user_id/ts) tokens are refused
 * with token_v1_no_longer_supported.
 *
 * v2 token shape: payloadB64.signatureHex
 *   payload = { sub, device_id, iat, exp, jti, mth, pth, bh }
 *   signature = HMAC-SHA256(payloadB64, authSecret)
 *
 * Binding: method, full path (originalUrl, query stripped), body sha256.
 * Replay: jti consumed via Redis SETNX with Firestore fallback.
 * Sign-in pass: a read-only request inside a live pass verifies the token under the secret
 * the last full check read, without a database read (core/auth/read-pass.ts).
 */

import { Request } from 'express';
import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import type { RedisCache } from '../../cache';
import { isValidFirestoreDocumentId } from '../../firestore-document-id';
import { resolveWalletAuthSecret } from '../../core/wallet/device-auth-secrets';
import { dropWalletReadPasses, isReadPassRequest, readPassEnabled, walletPassKey, walletReadPasses } from '../../core/auth/read-pass';

export const AUTH_NONCE_TTL_SECONDS = 120;
/**
 * 2026-10-17: the longest a token may still be valid for when it arrives. The app mints
 * `exp = now + 90 s`; the bound only has to cut off a captured token whose `exp` outlives the
 * jti nonce (which is also stretched to cover `exp` below). Generous enough for a phone clock
 * that runs minutes fast.
 */
export const AUTH_TOKEN_MAX_LIFETIME_MS = 15 * 60 * 1000;

export type WalletTokenResult =
  | { ok: true; userId: string; deviceId: string }
  | { ok: false; status: number; error: string };

type WalletTokenPayload = {
  sub?: string; exp?: number; jti?: string;
  mth?: string; pth?: string; bh?: string;
  device_id?: string; iat?: number;
};

export interface WalletAuthDeps {
  db: Firestore;
  cache: RedisCache;
}

export interface WalletAuthBinding {
  /** HTTP method the token is bound to. */
  method: string;
  /** Full request path (no querystring), normalised by the verifier. */
  path: string;
  /** sha256 hex of the canonical request body bytes. */
  bodyHash: string;
}

export async function verifyWalletAuthToken(
  token: string,
  req: Request,
  deps: WalletAuthDeps,
): Promise<WalletTokenResult> {
  // [Body-hash fix 2026-06-10] The client signs over the LITERAL body bytes
  // it sends (empty string for GET/no-body). req.rawBody, captured by the
  // express.json verify callback before parsing, is the source of truth for
  // those bytes. When no body was sent the callback never fires, so rawBody
  // is undefined and the canonical body is ''. The old fallback
  // `req.body ? JSON.stringify(req.body) : ''` was wrong: body-parser sets
  // req.body = {} for a bodyless request, and {} is truthy, so it hashed
  // '{}' and every GET failed with 'Token body hash mismatch' (the client
  // hashed ''). Re-serializing the parsed body is also unreliable for POSTs
  // (key reordering vs the raw bytes), so the parsed-body fallback is dropped.
  const rawBody = typeof req.rawBody === 'string' ? req.rawBody : '';
  const expectedBodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const reqFullPath = (req.originalUrl || req.url || req.path).split('?')[0];
  const binding: WalletAuthBinding = { method: req.method, path: reqFullPath, bodyHash: expectedBodyHash };
  const privateRequest = Boolean(req.body?.private_request || req.query?.private_query);

  // A read-only request inside a live sign-in pass: the token is still verified in full
  // (signature, method, path, body hash, single-use jti) under the secret the pass remembers,
  // with no database read and no location observation. Anything the pass cannot settle falls
  // through to the full check below.
  const allowPass = readPassEnabled() && isReadPassRequest(req);
  if (allowPass) {
    const served = await verifyFromWalletReadPass(token, binding, deps);
    if (served !== null) {
      if (!served.result.ok) return served.result;
      if (privateRequest) {
        try {
          openPrivateAuthenticatedRequest(req, served.secret);
        } catch {
          return { ok: false, status: 400, error: 'Private request could not be opened' };
        }
      }
      return served.result;
    }
  }

  const full = await verifyWalletTokenFull(token, binding, deps, allowPass);
  const result = full.result;
  if (result.ok && privateRequest) {
    try {
      openPrivateAuthenticatedRequest(req, full.secret);
    } catch {
      return { ok: false, status: 400, error: 'Private request could not be opened' };
    }
  }
  if (result.ok) await observeActorSession(deps.db, req, result.userId);
  return result;
}

/**
 * Core v2 wallet-auth verifier: validates a token against an explicitly
 * supplied method/path/body_hash binding. The middleware-bound verifier above
 * derives the binding from the Express request and delegates here. Always the
 * full check: it reads the credential every time.
 */
export async function verifyWalletAuthTokenWithBinding(
  token: string,
  binding: WalletAuthBinding,
  deps: WalletAuthDeps,
): Promise<WalletTokenResult> {
  return (await verifyWalletTokenFull(token, binding, deps)).result;
}

/**
 * The full check: the secret is read from the database, then signature, binding, body hash and
 * jti are checked. A success opens (or replaces) the sign-in pass for this user and device; a
 * credential the database no longer holds closes it on this instance.
 */
async function verifyWalletTokenFull(
  token: string,
  binding: WalletAuthBinding,
  deps: WalletAuthDeps,
  sharePass = false,
): Promise<{ result: WalletTokenResult; secret?: string }> {
  const checkedAtMs = Date.now();
  const envelope = await verifyWalletTokenEnvelope(token, binding, deps);
  if (!envelope.ok) return { result: envelope };
  const { parsed, resolved } = envelope;

  const refused = await finishWalletTokenChecks(parsed, binding, deps);
  if (refused !== null) return { result: refused };

  const key = walletPassKey(parsed.userId, parsed.deviceId);
  const pass = { userId: parsed.userId, deviceId: parsed.deviceId, secret: resolved.secret, scope: resolved.scope };
  if (sharePass) await walletReadPasses.setShared(key, pass, checkedAtMs, deps.cache);
  else if (readPassEnabled()) walletReadPasses.set(key, pass, checkedAtMs);
  return { result: { ok: true, userId: parsed.userId, deviceId: parsed.deviceId }, secret: resolved.secret };
}

/**
 * Serve a token from this user's and device's sign-in pass. Null when there is no live pass or the
 * token's signature does not verify under the remembered secret (the secret may have been replaced
 * since); the caller then takes the full check. A token that does verify under the remembered secret
 * is decided here: its binding, body hash and jti are checked exactly as the full check checks them.
 */
async function verifyFromWalletReadPass(
  token: string,
  binding: WalletAuthBinding,
  deps: WalletAuthDeps,
): Promise<{ result: WalletTokenResult; secret: string } | null> {
  const parsed = parseWalletToken(token);
  if (!parsed.ok) return null;
  const pass = await walletReadPasses.getShared(walletPassKey(parsed.userId, parsed.deviceId), deps.cache);
  if (pass === null || pass.userId !== parsed.userId || pass.deviceId !== parsed.deviceId) return null;
  if (!walletTokenSignatureValid(parsed, pass.secret)) return null;
  const mismatch = walletTokenBindingMismatch(parsed, binding);
  if (mismatch !== null) return { result: mismatch, secret: pass.secret };
  const refused = await finishWalletTokenChecks(parsed, binding, deps);
  if (refused !== null) return { result: refused, secret: pass.secret };
  return { result: { ok: true, userId: parsed.userId, deviceId: parsed.deviceId }, secret: pass.secret };
}

/** Body hash, then the single-use jti. Null when both pass. */
async function finishWalletTokenChecks(
  parsed: ParsedWalletToken,
  binding: WalletAuthBinding,
  deps: WalletAuthDeps,
): Promise<{ ok: false; status: number; error: string } | null> {
  const { payload, remainingMs } = parsed;
  if (payload.bh !== binding.bodyHash) {
    return { ok: false, status: 401, error: 'Token body hash mismatch' };
  }

  // jti replay: Redis SETNX with Firestore fallback when Redis is disabled.
  const nonceKey = `nonce:${payload.jti}`;
  // The consumed jti outlives the token: a replay after the nonce lapsed but before `exp`
  // was accepted before 2026-10-17.
  const nonceTtlSeconds = Math.max(AUTH_NONCE_TTL_SECONDS, Math.ceil(remainingMs / 1000) + 30);
  let nonceAccepted = false;
  if (deps.cache.isEnabled()) {
    nonceAccepted = await deps.cache.setNx(nonceKey, 1, nonceTtlSeconds);
  } else {
    const nonceRef = deps.db.collection('consumed_nonces').doc(payload.jti);
    try {
      await deps.db.runTransaction(async (txn) => {
        const doc = await txn.get(nonceRef);
        if (doc.exists) {
          throw new Error('nonce_reused');
        }
        txn.set(nonceRef, {
          consumed_at: Date.now(),
          expires_at: Date.now() + nonceTtlSeconds * 1000,
        });
      });
      nonceAccepted = true;
    } catch {
      nonceAccepted = false;
    }
  }
  if (!nonceAccepted) {
    return { ok: false, status: 401, error: 'Token already used (replay detected)' };
  }
  return null;
}

/**
 * The part of wallet-token verification that needs no request body, for the large-body
 * gate that runs BEFORE a body is read: format, expiry, the HMAC signature under the
 * account or device secret, and the method/path binding. It neither checks the body hash
 * nor consumes the single-use jti, so the full verification after the body arrives still
 * runs every check exactly once.
 */
export async function precheckWalletAuthToken(
  token: string,
  binding: Omit<WalletAuthBinding, 'bodyHash'>,
  deps: WalletAuthDeps,
): Promise<WalletTokenResult> {
  const envelope = await verifyWalletTokenEnvelope(token, binding, deps);
  return envelope.ok ? { ok: true, userId: envelope.parsed.userId, deviceId: envelope.parsed.deviceId } : envelope;
}

interface ParsedWalletToken {
  payloadB64: string;
  providedSignature: string;
  payload: WalletTokenPayload & { jti: string; mth: string; pth: string; bh: string };
  userId: string;
  deviceId: string;
  remainingMs: number;
}

type WalletTokenEnvelope =
  | { ok: true; parsed: ParsedWalletToken; resolved: { secret: string; scope: 'device' | 'account' } }
  | { ok: false; status: number; error: string };

/** Format, subject, device, expiry. Reads nothing. */
function parseWalletToken(
  token: string,
): { ok: true } & ParsedWalletToken | { ok: false; status: number; error: string } {
  const dotIndex = token.lastIndexOf('.');
  if (dotIndex === -1) {
    return { ok: false, status: 401, error: 'Invalid token format' };
  }

  const payloadB64 = token.substring(0, dotIndex);
  const providedSignature = token.substring(dotIndex + 1);

  let payload: WalletTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64').toString());
  } catch {
    return { ok: false, status: 400, error: 'malformed_token' };
  }

  if (!payload.sub) {
    // A v1 token carried `user_id` instead of `sub`; detect it to surface the
    // explicit upgrade error rather than a generic incomplete-payload error.
    if ((payload as { user_id?: unknown }).user_id) {
      return { ok: false, status: 401, error: 'token_v1_no_longer_supported' };
    }
    return { ok: false, status: 401, error: 'Incomplete token payload' };
  }
  if (!payload.jti || !payload.mth || !payload.pth || !payload.bh) {
    return { ok: false, status: 401, error: 'token_v1_no_longer_supported' };
  }

  const userId = payload.sub;
  const deviceId = payload.device_id;
  if (!deviceId || typeof deviceId !== 'string' || deviceId.length > 128) {
    return { ok: false, status: 401, error: 'Incomplete token payload' };
  }

  // `userId` (the UNSIGNED payload `sub`, read before the HMAC is checked)
  // becomes a Firestore document path at `auth_secrets/{userId}` below.
  // `.doc(userId)` throws SYNCHRONOUSLY on a '/'; because this async verifier is
  // awaited un-wrapped by the extracted wallet-owner / pvt-dual middlewares, that
  // throw would reject uncaught and crash the process. Reject a non-document-id
  // `sub` here — at the single choke point every wallet-token caller shares —
  // BEFORE it reaches `.doc()`. A relay-minted `usr_`/`user_` id always passes.
  if (!isValidFirestoreDocumentId(userId)) {
    return { ok: false, status: 401, error: 'Invalid token subject' };
  }

  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    // A string `exp` ("never") compared as NaN and never expired (2026-10-17).
    return { ok: false, status: 401, error: 'Token missing expiry' };
  }
  if (Date.now() > payload.exp) {
    return { ok: false, status: 401, error: 'Token expired' };
  }
  const remainingMs = payload.exp - Date.now();
  if (remainingMs > AUTH_TOKEN_MAX_LIFETIME_MS) {
    return { ok: false, status: 401, error: 'Token expiry too far ahead' };
  }

  return {
    ok: true,
    payloadB64,
    providedSignature,
    payload: { ...payload, jti: payload.jti, mth: payload.mth, pth: payload.pth, bh: payload.bh },
    userId,
    deviceId,
    remainingMs,
  };
}

function walletTokenSignatureValid(parsed: ParsedWalletToken, secret: string): boolean {
  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(parsed.payloadB64)
    .digest('hex');
  // A 64-char NON-hex signature decodes to a shorter buffer and made
  // timingSafeEqual throw → every wallet-auth route answered 503 to an
  // unauthenticated caller (2026-10-17). Shape first, then the compare.
  return /^[0-9a-f]{64}$/i.test(parsed.providedSignature)
    && parsed.providedSignature.length === expectedSignature.length
    && crypto.timingSafeEqual(
      Buffer.from(parsed.providedSignature, 'hex'),
      Buffer.from(expectedSignature, 'hex'),
    );
}

function walletTokenBindingMismatch(
  parsed: ParsedWalletToken,
  binding: Omit<WalletAuthBinding, 'bodyHash'>,
): { ok: false; status: number; error: string } | null {
  if (parsed.payload.mth !== binding.method) {
    return { ok: false, status: 401, error: 'Token method mismatch' };
  }
  const normalizedTokenPath = parsed.payload.pth.replace(/\/+$/, '').toLowerCase();
  const normalizedReqPath = binding.path.replace(/\/+$/, '').toLowerCase();
  if (normalizedTokenPath !== normalizedReqPath) {
    return { ok: false, status: 401, error: 'Token path mismatch' };
  }
  return null;
}

async function verifyWalletTokenEnvelope(
  token: string,
  binding: Omit<WalletAuthBinding, 'bodyHash'>,
  deps: WalletAuthDeps,
): Promise<WalletTokenEnvelope> {
  const parsed = parseWalletToken(token);
  if (!parsed.ok) return parsed;

  // Recovery replaces this record atomically with owner state. Redis cannot
  // participate in that transaction: a stale cached secret must never extend
  // the old key's authority after the recovery commits.
  // A device that signed in with its own credential (several devices on one wallet) verifies
  // against that device's secret; every other device against the account secret.
  const resolved = await resolveWalletAuthSecret(deps.db, parsed.userId, parsed.deviceId);
  if (!resolved.ok) {
    // The database no longer holds a credential for this device: its pass on this instance ends.
    if (resolved.status === 401) dropWalletReadPasses(parsed.userId, parsed.deviceId);
    return { ok: false, status: resolved.status, error: resolved.error };
  }

  if (!walletTokenSignatureValid(parsed, resolved.secret)) {
    return { ok: false, status: 401, error: 'Invalid token signature' };
  }
  const mismatch = walletTokenBindingMismatch(parsed, binding);
  if (mismatch !== null) return mismatch;

  return { ok: true, parsed, resolved: { secret: resolved.secret, scope: resolved.scope } };
}
