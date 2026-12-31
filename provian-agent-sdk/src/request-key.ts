/**
 * The agent's request-signing key — an Ed25519 key (the Web Bot Auth algorithm) a presentation can
 * bind, so the presentation rides inside an HTTP Message Signature (http-signature.ts).
 *
 * The presenter's proof of possession signs the key's RFC 7638 JWK thumbprint into the presentation
 * binding (`rkey=` line) and Provian states it as `request_key_thumbprint` under its signature; a
 * gate accepts a request only when its signature verifies under a key with that thumbprint.
 *
 * One key per agent wallet, generated once and kept beside the agent's other keys:
 * `~/.provian/request-keys/<wallet_id>.json` (0600, private key PKCS8 PEM). It is never logged and
 * never sent anywhere — only its public JWK rides in a present call.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { atomicReplacePrivateFile } from './durable-private-file';

export interface Ed25519PublicJwk {
  readonly kty: 'OKP';
  readonly crv: 'Ed25519';
  readonly x: string;
}

/** An agent's request-signing key. `privateKey` stays in this process. */
export interface RequestKey {
  readonly publicJwk: Ed25519PublicJwk;
  /** RFC 7638 thumbprint (SHA-256, base64url) — the `keyid` and the bound `request_key_thumbprint`. */
  readonly thumbprint: string;
  readonly privateKey: KeyObject;
  /** Whose key it is, when it was loaded for a wallet. */
  readonly owner?: { readonly walletId: string; readonly home?: string };
}

export const REQUEST_KEY_THUMBPRINT_RE = /^[A-Za-z0-9_-]{43}$/;

/** RFC 7638 thumbprint over the required members in lexicographic order (byte-identical to the relay). */
export function jwkThumbprint(jwk: Ed25519PublicJwk): string {
  const canonical = `{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}"}`;
  return createHash('sha256').update(canonical, 'utf8').digest('base64url');
}

/** Parse an untrusted public JWK. Only Ed25519 public keys; a private member is refused. */
export function parseRequestKeyJwk(raw: unknown): Ed25519PublicJwk | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.kty !== 'OKP' || r.crv !== 'Ed25519' || typeof r.x !== 'string') return null;
  if ('d' in r) return null;
  if (!/^[A-Za-z0-9_-]{43}$/.test(r.x) || Buffer.from(r.x, 'base64url').length !== 32) return null;
  return { kty: 'OKP', crv: 'Ed25519', x: r.x };
}

/** A request key from an Ed25519 private key (KeyObject or PKCS8 PEM). */
export function requestKeyFromPrivate(privateKey: KeyObject | string): RequestKey {
  const key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('a request key must be Ed25519');
  const jwk = createPublicKey(key).export({ format: 'jwk' }) as { x?: string };
  if (typeof jwk.x !== 'string') throw new Error('could not export the request key');
  const publicJwk: Ed25519PublicJwk = { kty: 'OKP', crv: 'Ed25519', x: jwk.x };
  return { publicJwk, thumbprint: jwkThumbprint(publicJwk), privateKey: key };
}

export function generateRequestKey(): RequestKey {
  return requestKeyFromPrivate(generateKeyPairSync('ed25519').privateKey);
}

export function requestKeyPath(walletId: string, home = os.homedir()): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(walletId)) throw new Error('walletId is not a valid wallet id');
  return path.join(home, '.provian', 'request-keys', `${walletId}.json`);
}

/**
 * This agent's request key: the persisted one, or a new one generated and persisted once. A file
 * that does not parse is refused (never silently replaced).
 */
export function loadOrCreateRequestKey(walletId: string, opts: { home?: string } = {}): RequestKey {
  const file = requestKeyPath(walletId, opts.home);
  const owner = { walletId, ...(opts.home === undefined ? {} : { home: opts.home }) };
  if (fs.existsSync(file)) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { v?: unknown; wallet_id?: unknown; private_key_pem?: unknown };
    if (raw.v !== 1 || raw.wallet_id !== walletId || typeof raw.private_key_pem !== 'string') {
      throw new Error(`the request key file ${file} is not this wallet's; it was left unchanged`);
    }
    return { ...requestKeyFromPrivate(raw.private_key_pem), owner };
  }
  const key = generateRequestKey();
  const pem = key.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  atomicReplacePrivateFile(file, JSON.stringify({ v: 1, wallet_id: walletId, public_jwk: key.publicJwk, private_key_pem: pem }));
  return { ...key, owner };
}
