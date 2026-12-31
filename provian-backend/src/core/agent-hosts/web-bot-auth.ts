/**
 * WEB BOT AUTH DIRECTORIES — an agent's request keys, published on its own provian.ai hostname.
 *
 * The agent signs the directory on its own machine with each key in it and sends the public keys and
 * the signatures here. The relay checks every signature, keeps them and serves them unchanged. It
 * never holds a private key and cannot make or extend a directory.
 *
 * Beside the directory it serves Provian's signed statement of which agent the keys belong to
 * (`typ` `provian-agent-binding+jwt`), so a gate can apply the standing feed to a signed request.
 *
 * An agent's host is a name it claimed (`<name>.provian.ai`) or the one made from its wallet id
 * (`aw-<id>.provian.ai`). A key rotation retires what the old key published: nothing is served until
 * the agent publishes again.
 */
import { createHash, createPublicKey, verify as verifySignature } from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import type { AgentWalletDocument } from '../agent-wallet/types';
import { isHalted } from '../agent-wallet/owner-halt';
import { COMMONS_NAME_CLAIMS_COLLECTION } from '../commons/name-registry';
import type { PresentationSigningKey } from '../presentation/signer';
import { signCompactJws } from '../presentation/signer';
import { loadStandingHandleSecret, presenterHandle } from '../standing-feed/handles';

export const AGENT_HOSTS_COLLECTION = 'agent_web_bot_auth_v1';
export const AGENT_HOST_SUFFIX = '.provian.ai';
export const DIRECTORY_TAG = 'http-message-signatures-directory';
export const DIRECTORY_CONTENT_TYPE = 'application/http-message-signatures-directory+json';
export const AGENT_BINDING_TYP = 'provian-agent-binding+jwt';
export const AGENT_BINDING_TTL_SECONDS = 3600;
export const DIRECTORY_MAX_KEYS = 4;
export const DIRECTORY_MAX_LIFETIME_SECONDS = 90 * 86_400;
const CLOCK_SKEW_SECONDS = 60;

/** Hosts that are Provian's own, now or for mail and other services. No agent publishes on one. */
const RESERVED = new Set([
  'api', 'app', 'www', 'ops', 'feed', 'facilitator', 'pay', 'voice', 'security', 'work', 'media', 'mtl', 'mail', 'email', 'smtp', 'imap', 'pop',
  'relay', 'mcp', 'rpc', 'oauth', 'sso', 'id', 'identity', 'payments', 'checkout', 'receipt', 'receipts', 'recorder',
  'agent', 'agents', 'registry', 'validator', 'standing', 'console', 'dashboard', 'portal', 'download', 'downloads',
  'send', 'admin', 'root', 'auth', 'login', 'signin', 'signup', 'account', 'accounts', 'support', 'help', 'billing',
  'status', 'docs', 'blog', 'dev', 'staging', 'test', 'cdn', 'static', 'assets', 'gate', 'gates', 'verify', 'provian',
  'foundation', 'commons', 'court', 'recourse', 'wallet', 'pvt', 'ns1', 'ns2', 'autodiscover', 'autoconfig',
]);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;

export class AgentHostError extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(reason);
    this.name = 'AgentHostError';
  }
}

export interface DirectoryKey { readonly kty: 'OKP'; readonly crv: 'Ed25519'; readonly x: string; readonly kid: string }

interface StoredDirectory {
  readonly schema: 'agent-web-bot-auth/v1';
  readonly label: string;
  readonly wallet_id: string;
  /** The wallet key epoch that published it. */
  readonly epoch: number;
  readonly keys: readonly DirectoryKey[];
  readonly signature_inputs: readonly string[];
  readonly signatures: readonly string[];
  readonly expires_at: number;
  readonly published_at_ms: number;
}

/** The host every agent has without claiming a name. */
export function defaultHostLabel(walletId: string): string | null {
  const id = /^wallet_aw_([a-z0-9-]{8,59})$/.exec(walletId.toLowerCase())?.[1];
  return id !== undefined && LABEL.test(`aw-${id}`) ? `aw-${id}` : null;
}

export function hostLabelOf(host: unknown): string | null {
  if (typeof host !== 'string') return null;
  const lower = host.trim().toLowerCase();
  const label = lower.endsWith(AGENT_HOST_SUFFIX) ? lower.slice(0, -AGENT_HOST_SUFFIX.length) : lower;
  return LABEL.test(label) && !label.startsWith('xn--') && !RESERVED.has(label) ? label : null;
}

function thumbprintOf(x: string): string {
  return createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`, 'utf8').digest('base64url');
}

/** Exactly the parameters Cloudflare requires, in the SDK's order, so what is served is what was checked. */
const PARAMS = /^\("@authority";req\);created=(\d{1,12});expires=(\d{1,12});nonce="([A-Za-z0-9_-]{16,128})";keyid="([A-Za-z0-9_-]{43})";alg="ed25519";tag="http-message-signatures-directory"$/;

/** Check keys and signatures for one host. Throws {@link AgentHostError}. */
export function checkDirectory(host: string, rawKeys: unknown, rawSignatures: unknown, nowSeconds: number): Pick<StoredDirectory, 'keys' | 'signature_inputs' | 'signatures' | 'expires_at'> {
  if (!Array.isArray(rawKeys) || rawKeys.length < 1 || rawKeys.length > DIRECTORY_MAX_KEYS
    || !Array.isArray(rawSignatures) || rawSignatures.length !== rawKeys.length) throw new AgentHostError(400, 'directory_malformed');
  const keys: DirectoryKey[] = [];
  const inputs: string[] = [];
  const signatures: string[] = [];
  let expiresAt = Number.MAX_SAFE_INTEGER;
  for (const [i, raw] of (rawKeys as unknown[]).entries()) {
    const k = raw as Record<string, unknown> | null;
    const s = (rawSignatures as unknown[])[i] as Record<string, unknown> | null;
    if (k !== null && typeof k === 'object' && 'd' in k) throw new AgentHostError(400, 'private_key_refused');
    if (k?.kty !== 'OKP' || k.crv !== 'Ed25519' || typeof k.x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(k.x)
      || typeof s?.params !== 'string' || typeof s.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(s.signature)) {
      throw new AgentHostError(400, 'directory_malformed');
    }
    const kid = thumbprintOf(k.x);
    const params = PARAMS.exec(s.params);
    if (params === null || params[4] !== kid || keys.some((other) => other.kid === kid)) throw new AgentHostError(400, 'directory_signature_malformed');
    const created = Number(params[1]);
    const expires = Number(params[2]);
    if (created > nowSeconds + CLOCK_SKEW_SECONDS || expires <= nowSeconds || expires - created > DIRECTORY_MAX_LIFETIME_SECONDS) {
      throw new AgentHostError(400, 'directory_signature_window');
    }
    const base = `"@authority";req: ${host}\n"@signature-params": ${s.params}`;
    let valid = false;
    try {
      valid = verifySignature(null, Buffer.from(base, 'utf8'), createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: k.x }, format: 'jwk' }), Buffer.from(s.signature, 'base64'));
    } catch { /* a key that does not parse signed nothing */ }
    if (!valid) throw new AgentHostError(400, 'directory_signature_invalid');
    keys.push({ kty: 'OKP', crv: 'Ed25519', x: k.x, kid });
    inputs.push(s.params);
    signatures.push(s.signature);
    expiresAt = Math.min(expiresAt, expires);
  }
  return { keys, signature_inputs: inputs, signatures, expires_at: expiresAt };
}

const epochOf = (wallet: Partial<AgentWalletDocument>): number => {
  const n = (wallet as { rotation_count?: unknown }).rotation_count ?? 0;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new AgentHostError(503, 'key_epoch_unavailable');
  return n;
};

async function ownsLabel(db: Firestore, walletId: string, label: string): Promise<boolean> {
  if (label === defaultHostLabel(walletId)) return true;
  // `aw-` labels are made from wallet ids, so a claimed name can never stand in for another agent's.
  if (label.startsWith('aw-')) return false;
  const claim = (await db.collection(COMMONS_NAME_CLAIMS_COLLECTION).doc(label).get()).data();
  return claim?.wallet_id === walletId;
}

export interface PublishedDirectory {
  readonly host: string;
  readonly directory_url: string;
  readonly keys: readonly string[];
  readonly expires_at: number;
}

/** Publish (or replace) the directory on one of the caller's own hosts. */
export async function publishDirectory(db: Firestore, input: {
  readonly walletId: string; readonly host: unknown; readonly keys: unknown; readonly signatures: unknown;
}, nowMs: number): Promise<PublishedDirectory> {
  const label = hostLabelOf(input.host);
  if (label === null) throw new AgentHostError(400, 'host_invalid');
  if (!await ownsLabel(db, input.walletId, label)) throw new AgentHostError(403, 'host_not_yours');
  const host = label + AGENT_HOST_SUFFIX;
  const checked = checkDirectory(host, input.keys, input.signatures, Math.floor(nowMs / 1000));
  await db.runTransaction(async (txn) => {
    const wallet = (await txn.get(db.collection('agent_wallets').doc(input.walletId))).data() as Partial<AgentWalletDocument> | undefined;
    if (wallet?.status !== 'active') throw new AgentHostError(403, 'wallet_not_active');
    const row: StoredDirectory = {
      schema: 'agent-web-bot-auth/v1', label, wallet_id: input.walletId, epoch: epochOf(wallet), ...checked, published_at_ms: nowMs,
    };
    txn.set(db.collection(AGENT_HOSTS_COLLECTION).doc(label), row);
  });
  return { host, directory_url: `https://${host}/.well-known/${DIRECTORY_TAG}`, keys: checked.keys.map((k) => k.kid), expires_at: checked.expires_at };
}

/** Take the directory down. The keys stop being vouched for at once, caches aside. */
export async function removeDirectory(db: Firestore, walletId: string, host: unknown): Promise<boolean> {
  const label = hostLabelOf(host);
  if (label === null) throw new AgentHostError(400, 'host_invalid');
  const ref = db.collection(AGENT_HOSTS_COLLECTION).doc(label);
  return db.runTransaction(async (txn) => {
    const row = (await txn.get(ref)).data();
    if (!row) return false;
    if (row.wallet_id !== walletId) throw new AgentHostError(403, 'host_not_yours');
    txn.delete(ref);
    return true;
  });
}

/** The live directory on a host, or null: none, expired, the wallet closed, its key rotated since, or the name no longer its own. */
async function liveDirectory(db: Firestore, label: string, nowMs: number): Promise<StoredDirectory | null> {
  const row = (await db.collection(AGENT_HOSTS_COLLECTION).doc(label).get()).data() as StoredDirectory | undefined;
  if (row?.schema !== 'agent-web-bot-auth/v1' || row.expires_at * 1000 <= nowMs) return null;
  const wallet = (await db.collection('agent_wallets').doc(row.wallet_id).get()).data() as Partial<AgentWalletDocument> | undefined;
  if (wallet?.status !== 'active' || epochOf(wallet) !== row.epoch) return null;
  return await ownsLabel(db, row.wallet_id, label) ? row : null;
}

export interface ServedDirectory { readonly body: string; readonly signatureInput: string; readonly signature: string; readonly maxAgeSeconds: number }

export async function readDirectory(db: Firestore, host: unknown, nowMs: number): Promise<ServedDirectory | null> {
  const label = hostLabelOf(host);
  const row = label === null ? null : await liveDirectory(db, label, nowMs);
  if (row === null) return null;
  return {
    body: JSON.stringify({ keys: row.keys }),
    signatureInput: row.signature_inputs.map((s, i) => `sig${i + 1}=${s}`).join(', '),
    signature: row.signatures.map((s, i) => `sig${i + 1}=:${s}:`).join(', '),
    // Never cached past the signature's own end.
    maxAgeSeconds: Math.max(0, Math.min(300, row.expires_at - Math.ceil(nowMs / 1000))),
  };
}

/** Provian's signed statement of which agent the host's keys belong to, or null. */
export async function readBinding(db: Firestore, host: unknown, key: PresentationSigningKey, nowMs: number, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const label = hostLabelOf(host);
  const row = label === null ? null : await liveDirectory(db, label, nowMs);
  if (row === null) return null;
  const secret = loadStandingHandleSecret(env);
  if (!secret) throw new AgentHostError(503, 'standing_handle_unavailable');
  const iat = Math.floor(nowMs / 1000);
  return signCompactJws({
    iss: 'https://provian.ai',
    host: row.label + AGENT_HOST_SUFFIX,
    standing_handle: presenterHandle(secret, row.wallet_id, row.epoch),
    status: await isHalted(db, row.wallet_id) ? 'halted' : 'active',
    keys: row.keys.map((k) => k.kid),
    iat,
    exp: Math.min(iat + AGENT_BINDING_TTL_SECONDS, row.expires_at),
  }, key, AGENT_BINDING_TYP);
}
