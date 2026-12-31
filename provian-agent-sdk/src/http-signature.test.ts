import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  contentDigest,
  createSignedFetch,
  requiredComponents,
  serializeSignatureParams,
  signRequest,
  signatureBase,
  verifySignedRequest,
  PRESENTATION_HEADER,
  REQUEST_KEY_HEADER,
  type PresentForChallenge,
} from './http-signature';
import { generateRequestKey, jwkThumbprint, loadOrCreateRequestKey, parseRequestKeyJwk, requestKeyFromPrivate } from './request-key';
import { ChallengeRefusedError, generateRequesterKey, signChallengeEnvelope, type ChallengeEnvelope } from './challenge';
import { privateKeyToAddress } from 'viem/accounts';

// The x402 signer checks Base addresses against the live protocol set; the paid flow here is offline.
vi.mock('./protocol-transaction', async (orig) => ({ ...(await orig<typeof import('./protocol-transaction')>()), assertCurrentProtocolAddresses: vi.fn(async () => undefined) }));

describe('request key', () => {
  it('the thumbprint is the relay\'s RFC 7638 value (pinned vector)', () => {
    expect(jwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: 'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg' })).toBe('1IG2tMH7J2wbJZnOf8LJzQitKf7LMvoAElsuDMVM54Y');
  });

  it('is generated once per wallet and reloaded; a foreign file is refused, never replaced (RED)', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-rk-'));
    const a = loadOrCreateRequestKey('wallet_aw_1', { home });
    const b = loadOrCreateRequestKey('wallet_aw_1', { home });
    expect(b.thumbprint).toBe(a.thumbprint);
    const file = path.join(home, '.provian', 'request-keys', 'wallet_aw_1.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...raw, wallet_id: 'wallet_aw_2' }));
    expect(() => loadOrCreateRequestKey('wallet_aw_1', { home })).toThrow(/not this wallet's/);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).wallet_id).toBe('wallet_aw_2');
  });

  it('RED: a JWK carrying a private member or the wrong curve is refused', () => {
    const k = generateRequestKey();
    expect(parseRequestKeyJwk(k.publicJwk)).toEqual(k.publicJwk);
    expect(parseRequestKeyJwk({ ...k.publicJwk, d: 'x' })).toBeNull();
    expect(parseRequestKeyJwk({ ...k.publicJwk, crv: 'X25519' })).toBeNull();
  });
});

describe('RFC 9421 signing', () => {
  const key = requestKeyFromPrivate(generateRequestKey().privateKey);

  it('covers method, authority, path, query, content-digest and the presentation header', () => {
    const req = { method: 'post', authority: 'Gate.Example.com:443', path: '/r', query: 'a=1', headers: { [PRESENTATION_HEADER]: 'tok' }, body: '{"x":1}' };
    const headers = signRequest(req, key, { created: 1000, nonce: 'n'.repeat(43) });
    expect(headers['content-digest']).toBe(contentDigest('{"x":1}'));
    expect(headers['signature-input']).toBe(`sig1=("@method" "@authority" "@path" "@query" "content-digest" "provian-presentation");created=1000;expires=1060;nonce="${'n'.repeat(43)}";keyid="${key.thumbprint}";alg="ed25519";tag="web-bot-auth"`);
    expect(headers.signature).toMatch(/^sig1=:[A-Za-z0-9+/]+={0,2}:$/);
    const signed = { ...req, headers };
    expect(signatureBase(signed, { components: requiredComponents(signed), created: 1000, expires: 1060, nonce: 'n'.repeat(43), keyid: key.thumbprint }))
      .toBe([
        '"@method": POST', '"@authority": gate.example.com', '"@path": /r', '"@query": ?a=1',
        `"content-digest": ${contentDigest('{"x":1}')}`, '"provian-presentation": tok',
        `"@signature-params": ${serializeSignatureParams({ components: requiredComponents(signed), created: 1000, expires: 1060, nonce: 'n'.repeat(43), keyid: key.thumbprint })}`,
      ].join('\n'));
    expect(verifySignedRequest(signed, key.publicJwk)).toBe(true);
  });

  it('RED: a changed body, path, presentation or key fails verification', () => {
    const req = { method: 'GET', authority: 'g.test', path: '/r', headers: { [PRESENTATION_HEADER]: 'tok' } };
    const headers = signRequest(req, key, { created: 1 });
    expect(verifySignedRequest({ ...req, headers }, key.publicJwk)).toBe(true);
    expect(verifySignedRequest({ ...req, path: '/other', headers }, key.publicJwk)).toBe(false);
    expect(verifySignedRequest({ ...req, headers: { ...headers, [PRESENTATION_HEADER]: 'other' } }, key.publicJwk)).toBe(false);
    expect(verifySignedRequest({ ...req, headers }, generateRequestKey().publicJwk)).toBe(false);
    const withBody = { ...req, body: 'a' };
    const h2 = signRequest(withBody, key, { created: 1 });
    expect(verifySignedRequest({ ...withBody, body: 'b', headers: h2 }, key.publicJwk)).toBe(false);
  });
});

// ── A stand-in gate speaking the challenge / x402 wire ──────────────────────────────────────────
const NOW = 1_790_000_100;
const GATE_KEY = generateRequesterKey({ kid: 'g1' });
function gateChallenge(): ChallengeEnvelope {
  return signChallengeEnvelope({
    audience: 'gate.test', challenge: 'z'.repeat(64), issuedAt: NOW - 10, expiresAt: NOW + 600,
    requester: { type: 'domain', id: 'gate.test', kid: 'g1' }, require: { device_binding: true },
  }, GATE_KEY.privateKeyPem);
}
const b64url = (o: unknown): string => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
const PAY_KEY = '0x' + '11'.repeat(32);
const ACCEPTS = [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', payTo: '0x' + '22'.repeat(20), maxTimeoutSeconds: 60 }];

function gate(opts: { paid?: boolean; challenge?: ChallengeEnvelope }) {
  const seen: Array<{ headers: Record<string, string>; url: string }> = [];
  const windows = new Set<string>();
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    seen.push({ headers, url: url.toString() });
    const keyid = /keyid="([^"]+)"/.exec(headers['signature-input'] ?? '')?.[1];
    const presentedKey = headers[REQUEST_KEY_HEADER] ? parseRequestKeyJwk(JSON.parse(Buffer.from(headers[REQUEST_KEY_HEADER], 'base64url').toString('utf8'))) : null;
    const signedOk = (jwk: ReturnType<typeof parseRequestKeyJwk>) => !!jwk && verifySignedRequest({ method: String(init?.method ?? 'GET'), authority: url.host, path: url.pathname, query: url.search.slice(1), headers }, jwk);
    if (headers[PRESENTATION_HEADER] && signedOk(presentedKey) && (!opts.paid || headers['payment-signature'])) {
      windows.add(keyid as string);
      return new Response('ok', { status: 200 });
    }
    if (keyid && windows.has(keyid) && !headers[PRESENTATION_HEADER]) return new Response('ok-window', { status: 200 });
    const env = opts.challenge ?? gateChallenge();
    const h = { 'www-authenticate': `Provian challenge="${b64url(env)}"`, 'provian-challenge': b64url(env) };
    if (opts.paid) return new Response(JSON.stringify({ x402Version: 2, resource: { url: url.toString() }, accepts: ACCEPTS, extensions: { 'provian-presentation': { challenge: env } } }), { status: 402, headers: h });
    return new Response(JSON.stringify({ error: 'presentation_required' }), { status: 401, headers: h });
  }) as typeof fetch;
  return { fetchFn, seen };
}

describe('signedFetch', () => {
  const fetchRequesterKeys = async () => [GATE_KEY.publicJwk];

  it('401 → verify, present with the request key bound, retry signed with the token; later requests carry only the signature', async () => {
    const key = generateRequestKey();
    const g = gate({});
    const present = vi.fn<PresentForChallenge>(async (_env, ctx) => ({ token: `TOKEN-${ctx.requestKey.thumbprint}` }));
    const f = createSignedFetch({ agentName: 'Provian-Test', requestKey: key, present, fetchRequesterKeys, fetchFn: g.fetchFn, nowSeconds: () => NOW });
    const res = await f('https://gate.test/r?x=1');
    expect(res.status).toBe(200);
    expect(present).toHaveBeenCalledTimes(1);
    expect(present.mock.calls[0][0].require).toEqual({ device_binding: true });
    const retry = g.seen[1].headers;
    expect(retry[PRESENTATION_HEADER]).toBe(`TOKEN-${key.thumbprint}`);
    expect(retry['signature-input']).toContain('"provian-presentation"');
    expect(retry['signature-input']).toContain('"@query"');
    const later = await f('https://gate.test/r');
    expect(await later.text()).toBe('ok-window');
    expect(g.seen[2].headers[PRESENTATION_HEADER]).toBeUndefined();
    expect(present).toHaveBeenCalledTimes(1);
  });

  it('402 with a challenge → present AND pay in the same retry', async () => {
    const key = generateRequestKey();
    const g = gate({ paid: true });
    const present = vi.fn<PresentForChallenge>(async () => ({ token: 'T' }));
    const f = createSignedFetch({ agentName: 'Provian-Test', requestKey: key, present, fetchRequesterKeys, fetchFn: g.fetchFn, nowSeconds: () => NOW,
      pay: { wallet: { privateKeyHex: PAY_KEY, address: privateKeyToAddress(PAY_KEY as `0x${string}`) }, maxAmountAtomic: 20000n } });
    const res = await f('https://gate.test/paid', { method: 'POST', body: '{"q":1}' });
    expect(res.status).toBe(200);
    expect(g.seen).toHaveLength(2);
    expect(g.seen[1].headers['payment-signature']).toBeTruthy();
    expect(g.seen[1].headers[PRESENTATION_HEADER]).toBe('T');
    expect(g.seen[1].headers['content-digest']).toBe(contentDigest('{"q":1}'));
  });

  it('RED: a 402 this fetch cannot pay is returned as is — nothing presented (nothing burned)', async () => {
    const g = gate({ paid: true });
    const present = vi.fn<PresentForChallenge>(async () => ({ token: 'T' }));
    const res = await createSignedFetch({ agentName: 'Provian-Test', requestKey: generateRequestKey(), present, fetchRequesterKeys, fetchFn: g.fetchFn, nowSeconds: () => NOW })('https://gate.test/paid');
    expect(res.status).toBe(402);
    expect(present).not.toHaveBeenCalled();
  });

  it('RED: a payment above the ceiling refuses before anything is presented', async () => {
    const g = gate({ paid: true });
    const present = vi.fn<PresentForChallenge>(async () => ({ token: 'T' }));
    const f = createSignedFetch({ agentName: 'Provian-Test', requestKey: generateRequestKey(), present, fetchRequesterKeys, fetchFn: g.fetchFn, nowSeconds: () => NOW,
      pay: { wallet: { privateKeyHex: PAY_KEY, address: privateKeyToAddress(PAY_KEY as `0x${string}`) }, maxAmountAtomic: 1n } });
    await expect(f('https://gate.test/paid')).rejects.toThrow();
    expect(present).not.toHaveBeenCalled();
  });

  it('RED: a tampered or expired challenge is refused before anything is presented', async () => {
    const tampered = { ...gateChallenge(), challenge: 'y'.repeat(64) };
    const g = gate({ challenge: tampered });
    const present = vi.fn<PresentForChallenge>(async () => ({ token: 'T' }));
    const f = createSignedFetch({ agentName: 'Provian-Test', requestKey: generateRequestKey(), present, fetchRequesterKeys, fetchFn: g.fetchFn, nowSeconds: () => NOW });
    await expect(f('https://gate.test/r')).rejects.toBeInstanceOf(ChallengeRefusedError);
    expect(present).not.toHaveBeenCalled();
    const g2 = gate({});
    const late = createSignedFetch({ agentName: 'Provian-Test', requestKey: generateRequestKey(), present, fetchRequesterKeys, fetchFn: g2.fetchFn, nowSeconds: () => NOW + 10_000 });
    await expect(late('https://gate.test/r')).rejects.toBeInstanceOf(ChallengeRefusedError);
    expect(present).not.toHaveBeenCalled();
  });

  it('RED: a challenge signed for a different domain or wallet requester is refused before any burn/present (H-6)', async () => {
    const otherDomain = signChallengeEnvelope({
      audience: 'bank.test', challenge: 'z'.repeat(64), issuedAt: NOW - 10, expiresAt: NOW + 600,
      requester: { type: 'domain', id: 'bank.test', kid: 'g1' },
    }, GATE_KEY.privateKeyPem);
    const g = gate({ challenge: otherDomain });
    const present = vi.fn<PresentForChallenge>(async () => ({ token: 'T' }));
    const f = createSignedFetch({ agentName: 'Provian-Test', requestKey: generateRequestKey(), present, fetchRequesterKeys, fetchFn: g.fetchFn, nowSeconds: () => NOW });
    await expect(f('https://evil.test/r')).rejects.toBeInstanceOf(ChallengeRefusedError);
    expect(present).not.toHaveBeenCalled();

    const walletEnv = signChallengeEnvelope({
      audience: 'wallet_aw_1', challenge: 'z'.repeat(64), issuedAt: NOW - 10, expiresAt: NOW + 600,
      requester: { type: 'wallet', id: 'wallet_aw_1', address: '0x' + '33'.repeat(20), kid: 'p1' },
    }, GATE_KEY.privateKeyPem);
    const gWallet = gate({ challenge: walletEnv });
    const fWallet = createSignedFetch({
      agentName: 'Provian-Test',
      requestKey: generateRequestKey(), present, fetchRequesterKeys,
      fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith('/v1/present/jwks')) return new Response(JSON.stringify({ keys: [GATE_KEY.publicJwk] }), { status: 200 });
        return gWallet.fetchFn(input, init);
      }) as typeof fetch,
      relayUrl: 'https://relay.test',
      nowSeconds: () => NOW,
    });
    await expect(fWallet('https://evil.test/r')).rejects.toBeInstanceOf(ChallengeRefusedError);
    expect(present).not.toHaveBeenCalled();
  });

  it('RED: a private destination is refused by the egress guard before any request leaves', async () => {
    const g = gate({});
    const f = createSignedFetch({ agentName: 'Provian-Test', requestKey: generateRequestKey(), fetchFn: g.fetchFn, nowSeconds: () => NOW });
    await expect(f('https://127.0.0.1/r')).rejects.toThrow('egress refused');
    expect(g.seen).toHaveLength(0);
  });
});
