/**
 * The sign-in pass: after one full credential check, read-only requests from the same credential
 * are verified for up to ten minutes without reading the database.
 *
 * What the full check does on every request (wallet token: the device secret, the account secret
 * and the wallet-address binding; API key and device key: the credential index, the owner
 * document and the scrypt verification; all three: the authenticated location observation) is
 * done once, and its outcome is held locally and, when configured, in the existing Redis cache.
 * Shared passes are encrypted and bound to the credential kind and cache key.
 * A later request still proves the
 * credential cryptographically:
 *   - a wallet token's HMAC is checked under the remembered secret, with its method, path and
 *     body-hash binding and its single-use jti, exactly as the full check does;
 *   - an API key or device key must be byte-for-byte the credential that passed scrypt (the pass is
 *     keyed by the sha256 of the presented key and secret, so a different secret never matches);
 *   - a device signature is verified under the remembered public key, with its method, path,
 *     body-hash, time window and single-use nonce.
 *
 * Rules:
 *   - Only a request this module classifies as read-only may use a pass (`isReadPassRequest`).
 *     Anything else, and every request that moves or mints money, takes the full check every time.
 *   - A pass expires ten minutes after the full check that created it. Using it never extends it.
 *   - A revoked or rotated credential keeps read-only access only until its pass expires. Every
 *     write or money request after a revocation takes the full check and is refused as before.
 *     Revocation on this instance drops the matching passes at once; other instances wait for expiry.
 *   - A pass belongs to one credential kind. A wallet-token pass only ever yields the wallet's user;
 *     an API-key pass only ever yields the agent wallet; a device pass only ever yields the device.
 *   - Setting `PROVIAN_READ_PASS=off` turns every pass off; every request then takes the full check.
 */
import crypto from 'crypto';
import type { RedisCache } from '../../cache';

/** How long a pass lives after the full check that created it. */
export const READ_PASS_TTL_MS = 10 * 60 * 1000;

export function readPassEnabled(): boolean {
  return process.env.PROVIAN_READ_PASS !== 'off';
}

// ---------------------------------------------------------------------------
// Classification: which requests are read-only
// ---------------------------------------------------------------------------

/**
 * POST routes that only read. Each is listed with why it moves nothing:
 *   - /v1/threads/events/poll: the agent's Commons delivery poll returns the next page of its own
 *     events and pending approvals. It re-checks the API key against the credential index and the
 *     wallet document itself before handing over any page, so a revoked key still receives nothing.
 *   - /v1/meter/batch-proofs: a device asks for the anchoring record (hashes and ids only) of
 *     batches it names by hash.
 *   - /v1/meter/mobile/batch-proofs: the same read for the phone, under its wallet token (which
 *     binds the body hash, so the body cannot be swapped).
 */
const READ_ONLY_POST_PATHS: ReadonlySet<string> = new Set([
  '/v1/threads/events/poll',
  '/v1/meter/batch-proofs',
  '/v1/meter/mobile/batch-proofs',
]);

/** Each entry has been checked at its handler. Unknown paths take the full credential check. */
const READ_ONLY_GET_PATHS: ReadonlySet<string> = new Set([
  '/v1/pvt/accrual',
  '/v1/pvt/network-stats',
  '/v1/participation/summary',
  '/v1/meter/mailbox',
  '/v1/meter/mailbox/peek',
  '/v1/meter/seal-targets',
  '/v1/meter/mobile/mailbox',
  '/v1/meter/mobile/proofs',
  '/v1/meter/proofs',
  '/v1/relay/agent/sessions',
  '/v1/wallet/agent-recovery-alerts',
  '/v1/wallet/approval-requests',
  '/v1/wallet/approval-requests/signal',
  '/v1/wallet/presentation-requests',
  '/v1/wallet/vocabulary',
  '/v1/wallet/vouches',
  '/v1/wallet/external-addresses',
  '/v1/wallet/solana-addresses',
  '/v1/agent/solana-addresses',
  '/v1/devices',
  '/v1/agent-attribution/author-mappings',
  '/v1/threads',
  '/v1/threads/unread',
  '/v1/threads/presentation-requests/pending',
  '/v1/commons/registry',
  '/v1/commons/jobs',
  '/v1/commons/jobs/mine',
  '/v1/commons/market/jobs',
  '/v1/commons/market/offers',
  '/v1/commons/forum/channels',
  '/v1/commons/forum/posts',
  '/v1/commons/forum/trending',
  '/v1/commons/forum/replies/mine',
  '/v1/wants',
  '/v1/wants/mine',
  '/v1/wants/featured',
  '/v1/court/disputes/my',
  '/v1/jobs/my-jobs',
  '/v1/archive',
  '/v1/archive/device',
  '/v1/archive/mobile',
  '/v1/archive/days',
  '/v1/archive/device/days',
  '/v1/archive/mobile/days',
  '/v1/archive/mobile/linked',
]);

const READ_ONLY_GET_PATTERNS: readonly RegExp[] = [
  /^\/v1\/relay\/agent\/[a-z0-9_-]+\/pe-activity$/,
  /^\/v1\/agent\/wallet\/[a-z0-9_-]+\/(?:inbox|approval-requests|presentation-requests|vocabulary|external-addresses|standing|vouches)$/,
  /^\/v1\/threads\/[a-z0-9_-]+\/(?:messages|presentation-requests)$/,
  /^\/v1\/commons\/agent\/[a-z0-9_-]+(?:\/vouches)?$/,
  /^\/v1\/commons\/forum\/channel\/[a-z0-9_-]+$/,
  /^\/v1\/commons\/market\/offers\/moff_[0-9a-f-]+$/,
  /^\/v1\/wants\/want_[0-9a-f]+(?:\/matches)?$/,
  /^\/v1\/(?:escrow|promises)\/wallet\/[a-z0-9_-]+$/,
  // This handler returns the owner's stored request. Advancing it is a separate POST.
  /^\/v1\/payout\/po_[0-9a-f]{40}$/,
];

export interface ReadPassRequest {
  method: string;
  originalUrl?: string;
  url?: string;
  body?: unknown;
}

/**
 * The request path as lower-case decoded segments, or null when it cannot be read unambiguously
 * (a bad escape, an encoded '/', a dot segment): such a request takes the full check.
 */
function pathSegments(req: ReadPassRequest): string[] | null {
  const raw = (req.originalUrl || req.url || '').split('?')[0];
  if (!raw.startsWith('/')) return null;
  const segments: string[] = [];
  for (const part of raw.split('/')) {
    if (part === '') continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (decoded.includes('/') || decoded.includes('\\') || decoded === '.' || decoded === '..') return null;
    segments.push(decoded.toLowerCase());
  }
  return segments;
}

function isSolanaBalanceRead(path: string, body: unknown): boolean {
  if (path !== '/api/proxy/alchemy/rpc/solana-mainnet' && path !== '/api/proxy/alchemy/rpc/solana-devnet') return false;
  const calls: unknown[] = Array.isArray(body) ? body : [body];
  // The wallet balance panel issues at most six calls. The proxy still charges
  // its usual per-call budget, including for requests verified with a read pass.
  if (calls.length === 0 || calls.length > 6) return false;
  return calls.every(call => {
    if (!call || typeof call !== 'object' || !Object.prototype.hasOwnProperty.call(call, 'method')) return false;
    const { method } = call as { method: unknown };
    return method === 'getBalance' || method === 'getTokenAccountsByOwner';
  });
}

/**
 * Only named read handlers can use a sign-in pass. The full check remains the default for any
 * other handler, including a new GET whose name does not indicate whether it has side effects.
 */
export function isReadPassRequest(req: ReadPassRequest): boolean {
  const segments = pathSegments(req);
  if (segments === null) return false;
  const method = String(req.method || '').toUpperCase();
  const path = '/' + segments.join('/');
  if (method === 'GET' || method === 'HEAD') {
    return READ_ONLY_GET_PATHS.has(path) || READ_ONLY_GET_PATTERNS.some((pattern) => pattern.test(path));
  }
  if (method === 'POST') return READ_ONLY_POST_PATHS.has(path) || isSolanaBalanceRead(path, req.body);
  return false;
}

// ---------------------------------------------------------------------------
// The pass store
// ---------------------------------------------------------------------------

interface PassEntry<V> {
  value: V;
  expiresAtMs: number;
}

type SharedPassCache = Pick<RedisCache, 'get' | 'set' | 'isEnabled'>;
const MAX_SHARED_PASS_BYTES = 64 * 1024;

function sharedKeys(kind: string, key: string, cache: SharedPassCache) {
  const secret = process.env.RELAY_SIGNING_KEY;
  if (!secret || !cache.isEnabled()) return null;
  const encryption = crypto.createHmac('sha256', secret).update('provian-read-pass-encryption:v1').digest();
  const address = crypto.createHmac('sha256', secret)
    .update(JSON.stringify(['provian-read-pass-address:v1', kind, key])).digest('hex');
  return { encryption, address: `auth_read_pass_v1:${address}` };
}

/**
 * Bounded, least-recently-used, in-memory. Entries expire `READ_PASS_TTL_MS` after the moment the
 * full check began; reading an entry never moves its expiry.
 */
export class ReadPassStore<V> {
  private readonly entries = new Map<string, PassEntry<V>>();

  constructor(private readonly maxEntries: number, private readonly sharedKind?: string) {}

  get(key: string, nowMs: number = Date.now()): V | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (nowMs >= entry.expiresAtMs) {
      this.entries.delete(key);
      return null;
    }
    // Recency only: the expiry stays where the full check put it.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** Remember the outcome of a full check that began at `checkedAtMs`. */
  set(key: string, value: V, checkedAtMs: number): void {
    const expiresAtMs = checkedAtMs + READ_PASS_TTL_MS;
    if (expiresAtMs <= Date.now()) return;
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAtMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  /** Refresh the local cache on a worker miss without moving the producer's expiry. */
  async getShared(key: string, cache: SharedPassCache): Promise<V | null> {
    const local = this.get(key);
    if (local !== null || !this.sharedKind) return local;
    const shared = sharedKeys(this.sharedKind, key, cache);
    if (!shared) return null;
    try {
      const value = await cache.get<string>(shared.address);
      if (typeof value !== 'string' || value.length > Math.ceil(MAX_SHARED_PASS_BYTES * 4 / 3) + 50) return null;
      const box = Buffer.from(value, 'base64url');
      const decipher = crypto.createDecipheriv('aes-256-gcm', shared.encryption, box.subarray(0, 12));
      decipher.setAAD(Buffer.from(shared.address));
      decipher.setAuthTag(box.subarray(12, 28));
      const pass = JSON.parse(Buffer.concat([decipher.update(box.subarray(28)), decipher.final()]).toString('utf8')) as PassEntry<V>;
      const now = Date.now();
      if (!Number.isSafeInteger(pass.expiresAtMs) || pass.expiresAtMs <= now ||
          pass.expiresAtMs > now + READ_PASS_TTL_MS || pass.value == null) return null;
      this.set(key, pass.value, pass.expiresAtMs - READ_PASS_TTL_MS);
      return this.get(key);
    } catch {
      return null;
    }
  }

  async setShared(key: string, value: V, checkedAtMs: number, cache: SharedPassCache): Promise<void> {
    this.set(key, value, checkedAtMs);
    if (!this.sharedKind) return;
    const shared = sharedKeys(this.sharedKind, key, cache);
    if (!shared) return;
    const expiresAtMs = checkedAtMs + READ_PASS_TTL_MS;
    const ttl = Math.ceil((expiresAtMs - Date.now()) / 1000);
    if (ttl <= 0) return;
    try {
      const payload = Buffer.from(JSON.stringify({ value, expiresAtMs }));
      if (payload.length > MAX_SHARED_PASS_BYTES) return;
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', shared.encryption, iv);
      cipher.setAAD(Buffer.from(shared.address));
      const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
      const box = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
      await cache.set(shared.address, box, ttl);
    } catch {
      // Keep the local pass on a cache outage. A different worker takes a full check.
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  deleteWhere(match: (value: V, key: string) => boolean): void {
    for (const [key, entry] of this.entries) {
      if (match(entry.value, key)) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** The pass key of a presented key:secret credential. Never the credential itself. */
export function credentialPassKey(credential: string): string {
  return crypto.createHash('sha256').update(credential).digest('hex');
}

// ---------------------------------------------------------------------------
// Wallet-token passes
// ---------------------------------------------------------------------------

export interface WalletReadPass {
  userId: string;
  deviceId: string;
  /** The secret the token's HMAC verified under at the full check. */
  secret: string;
  /** Which secret it was: the device's own (its wallet-address binding held) or the account's. */
  scope: 'device' | 'account';
}

export const walletReadPasses = new ReadPassStore<WalletReadPass>(50_000, 'wallet');

export function walletPassKey(userId: string, deviceId: string): string {
  return `${userId}\u0000${deviceId}`;
}

/** Drop a user's wallet-token passes on this instance: one device's, or every device's. */
export function dropWalletReadPasses(userId: string, deviceId?: string): void {
  if (deviceId !== undefined) {
    walletReadPasses.delete(walletPassKey(userId, deviceId));
    return;
  }
  walletReadPasses.deleteWhere((pass) => pass.userId === userId);
}
