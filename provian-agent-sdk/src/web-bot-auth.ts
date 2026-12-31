/**
 * Web Bot Auth: publish this agent's request key on its own provian.ai hostname, and name that
 * hostname in every signed request (`Signature-Agent`).
 *
 * The directory is signed here, by the key it lists. Only the public key and the signature leave the
 * machine. The relay checks them, serves them at
 * `https://<host>/.well-known/http-message-signatures-directory` and signs, beside it, which agent
 * they belong to. The format is Cloudflare's: Ed25519, one signature per key over `"@authority";req`.
 */
import { randomBytes, sign as edSign } from 'crypto';
import fs from 'fs';
import path from 'path';
import { atomicReplacePrivateFile } from './durable-private-file';
import { guardedFetcher } from './guarded-fetch';
import { loadOrCreateRequestKey, requestKeyPath, type Ed25519PublicJwk, type RequestKey } from './request-key';

export const DIRECTORY_TAG = 'http-message-signatures-directory';
export const DIRECTORY_PATH = `/.well-known/${DIRECTORY_TAG}`;
/** How long one signature lasts. The observer publishes again well before it ends. */
export const DIRECTORY_LIFETIME_SECONDS = 60 * 86_400;
export const DIRECTORY_RENEW_BEFORE_SECONDS = 30 * 86_400;

/** The hostname every agent has without claiming a name. */
export function defaultAgentHost(walletId: string): string {
  const id = /^wallet_aw_([a-z0-9-]{8,59})$/.exec(walletId.toLowerCase())?.[1];
  if (id === undefined) throw new Error('only an agent wallet has a provian.ai hostname');
  return `aw-${id}.provian.ai`;
}

/** Accepts `atlas` or `atlas.provian.ai`. */
export function agentHostOf(value: string): string {
  const lower = value.trim().toLowerCase();
  const host = lower.includes('.') ? lower : `${lower}.provian.ai`;
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.provian\.ai$/.test(host)) throw new Error('host must be one name on provian.ai, with letters, digits and hyphens');
  return host;
}

/**
 * The name an agent sends as its User-Agent and a site writes in robots.txt: `Provian-` and the
 * agent's name on provian.ai. `atlas.provian.ai` is `Provian-Atlas`. Anyone can work it out from the
 * hostname in `Signature-Agent`. Names match in any letter case.
 */
export function agentNameOf(host: string): string {
  const label = agentHostOf(host).slice(0, -'.provian.ai'.length);
  return `Provian-${label.replace(/(^|-)([a-z])/g, (_, dash: string, c: string) => `${dash}${c.toUpperCase()}`)}`;
}

/** The name of this machine's agent: from the hostname it published, else the one every agent has. */
export function agentNameFor(walletId: string, opts: { readonly home?: string } = {}): string {
  return agentNameOf(publishedDirectory(walletId, opts)?.host ?? defaultAgentHost(walletId));
}

export interface DirectorySignature {
  readonly key: Ed25519PublicJwk;
  /** The `Signature-Input` member, without its label. */
  readonly params: string;
  /** base64 Ed25519 signature. */
  readonly signature: string;
  readonly expires: number;
}

/** Sign one key into the directory of `host`. */
export function signDirectory(host: string, key: Pick<RequestKey, 'publicJwk' | 'thumbprint' | 'privateKey'>, opts: { created?: number; lifetimeSeconds?: number; nonce?: string } = {}): DirectorySignature {
  const created = opts.created ?? Math.floor(Date.now() / 1000);
  const expires = created + (opts.lifetimeSeconds ?? DIRECTORY_LIFETIME_SECONDS);
  const nonce = opts.nonce ?? randomBytes(32).toString('base64url');
  const params = `("@authority";req);created=${created};expires=${expires};nonce="${nonce}";keyid="${key.thumbprint}";alg="ed25519";tag="${DIRECTORY_TAG}"`;
  const base = `"@authority";req: ${host}\n"@signature-params": ${params}`;
  return { key: key.publicJwk, params, signature: edSign(null, Buffer.from(base, 'utf8'), key.privateKey).toString('base64'), expires };
}

export interface WebBotAuthConfig {
  readonly relayUrl: string;
  readonly walletId: string;
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly home?: string;
  readonly fetchFn?: typeof fetch;
}

export interface PublishedRequestDirectory {
  readonly host: string;
  readonly directory_url: string;
  readonly keys: readonly string[];
  /** Unix seconds. */
  readonly expires_at: number;
}

const stateFile = (walletId: string, home?: string): string => requestKeyPath(walletId, home).replace(/\.json$/, '.directory.json');

async function call(config: WebBotAuthConfig, method: 'POST' | 'DELETE', suffix: string, body?: unknown): Promise<Record<string, unknown>> {
  const url = `${config.relayUrl.replace(/\/+$/, '')}/v1/agent/wallet/${encodeURIComponent(config.walletId)}/web-bot-auth${suffix}`;
  const response = await (config.fetchFn ?? guardedFetcher())(url, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}:${config.apiSecret}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  const reply = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok || reply === null) throw new Error(typeof reply?.error === 'string' ? reply.error : `http_${response.status}`);
  return reply;
}

/**
 * Publish this agent's request key on its hostname, in one step. The key is made on first use and
 * kept on this machine. Run it again any time: it replaces the directory with a freshly signed one.
 */
export async function publishRequestDirectory(config: WebBotAuthConfig, opts: { readonly host?: string; readonly nowSeconds?: number } = {}): Promise<PublishedRequestDirectory> {
  const key = loadOrCreateRequestKey(config.walletId, { home: config.home });
  const host = opts.host === undefined ? publishedDirectory(config.walletId, { home: config.home })?.host ?? defaultAgentHost(config.walletId) : agentHostOf(opts.host);
  const signed = signDirectory(host, key, opts.nowSeconds === undefined ? {} : { created: opts.nowSeconds });
  const reply = await call(config, 'POST', '', { host, keys: [signed.key], signatures: [{ params: signed.params, signature: signed.signature }] });
  if (reply.host !== host || !Array.isArray(reply.keys) || !reply.keys.includes(key.thumbprint)) throw new Error('directory_reply_mismatch');
  const published = { host, directory_url: `https://${host}${DIRECTORY_PATH}`, keys: [key.thumbprint], expires_at: signed.expires };
  atomicReplacePrivateFile(stateFile(config.walletId, config.home), JSON.stringify({ v: 1, wallet_id: config.walletId, ...published }));
  return published;
}

/** Take the directory down and stop naming it in requests. */
export async function removeRequestDirectory(config: WebBotAuthConfig, host?: string): Promise<{ readonly host: string; readonly removed: boolean }> {
  const name = host === undefined ? publishedDirectory(config.walletId, { home: config.home })?.host ?? defaultAgentHost(config.walletId) : agentHostOf(host);
  const reply = await call(config, 'DELETE', `/${encodeURIComponent(name)}`);
  if (publishedDirectory(config.walletId, { home: config.home })?.host === name) fs.rmSync(stateFile(config.walletId, config.home), { force: true });
  return { host: name, removed: reply.removed === true };
}

/** Stop naming the directory: a wallet key rotation retired it, and it is served again only once republished. */
export function forgetRequestDirectory(walletId: string, home?: string): boolean {
  const had = publishedDirectory(walletId, { home }) !== null;
  fs.rmSync(stateFile(walletId, home), { force: true });
  return had;
}

/** The directory this machine last published for the wallet, or null. A damaged file reads as none. */
export function publishedDirectory(walletId: string, opts: { readonly home?: string } = {}): PublishedRequestDirectory | null {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(walletId, opts.home), 'utf8')) as Partial<PublishedRequestDirectory> & { v?: unknown; wallet_id?: unknown };
    if (raw.v !== 1 || raw.wallet_id !== walletId || typeof raw.host !== 'string' || typeof raw.expires_at !== 'number') return null;
    const host = agentHostOf(raw.host);
    return { host, directory_url: `https://${host}${DIRECTORY_PATH}`, keys: Array.isArray(raw.keys) ? raw.keys.map(String) : [], expires_at: raw.expires_at };
  } catch {
    return null;
  }
}

/** The `Signature-Agent` value for this wallet's requests, or null when nothing live is published. */
export function signatureAgentFor(walletId: string, opts: { readonly home?: string; readonly nowSeconds?: number } = {}): string | null {
  const published = publishedDirectory(walletId, opts);
  return published !== null && published.expires_at > (opts.nowSeconds ?? Math.floor(Date.now() / 1000)) ? signatureAgentHeader(published.host) : null;
}

/** A quoted string. Cloudflare refuses the dictionary form. */
export function signatureAgentHeader(host: string): string {
  return `"https://${agentHostOf(host)}"`;
}

/** The directories on this machine whose signature ends soon (for the observer's renewal). */
export function directoriesDueForRenewal(home: string, nowSeconds: number): string[] {
  const dir = path.join(home, '.provian', 'request-keys');
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return files.filter((f) => f.endsWith('.directory.json')).map((f) => f.slice(0, -'.directory.json'.length))
    .filter((walletId) => {
      const published = publishedDirectory(walletId, { home });
      return published !== null && published.expires_at - nowSeconds < DIRECTORY_RENEW_BEFORE_SECONDS;
    });
}
