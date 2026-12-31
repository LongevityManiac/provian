import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signedFetch, verifySignedRequest } from './http-signature';
import { startDirectoryRenewal } from './observer/run-daemon';
import { generateRequestKey, loadOrCreateRequestKey, requestKeyPath } from './request-key';
import {
  agentHostOf, defaultAgentHost, directoriesDueForRenewal, forgetRequestDirectory, publishedDirectory, publishRequestDirectory, removeRequestDirectory,
  signatureAgentFor, DIRECTORY_LIFETIME_SECONDS,
} from './web-bot-auth';

const WALLET = 'wallet_aw_12345678-aaaa-bbbb-cccc-1234567890ab';
const HOST = 'aw-12345678-aaaa-bbbb-cccc-1234567890ab.provian.ai';
const NOW = 1_800_000_000;
let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

function relay(reply?: (body: Record<string, unknown>) => unknown) {
  const calls: { method: string; url: string; body: Record<string, unknown> }[] = [];
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ method: String(init?.method), url: String(url), body });
    const thumbprint = loadOrCreateRequestKey(WALLET, { home }).thumbprint;
    return new Response(JSON.stringify(reply?.(body) ?? (init?.method === 'DELETE' ? { removed: true } : { host: body.host, keys: [thumbprint] })));
  }) as typeof fetch;
  return { calls, config: { relayUrl: 'https://api.provian.ai/', walletId: WALLET, apiKey: 'k', apiSecret: 's', home, fetchFn } };
}

describe('publishing the request key', () => {
  it('sends only the public key and a signature, then names the directory in requests', async () => {
    const r = relay();
    expect(signatureAgentFor(WALLET, { home, nowSeconds: NOW })).toBeNull();
    const out = await publishRequestDirectory(r.config, { nowSeconds: NOW });
    expect(out).toMatchObject({ host: HOST, directory_url: `https://${HOST}/.well-known/http-message-signatures-directory`, expires_at: NOW + DIRECTORY_LIFETIME_SECONDS });
    expect(r.calls[0]).toMatchObject({ method: 'POST', url: `https://api.provian.ai/v1/agent/wallet/${WALLET}/web-bot-auth` });
    const stored = JSON.parse(fs.readFileSync(requestKeyPath(WALLET, home), 'utf8')) as { private_key_pem: string };
    expect(Object.keys((r.calls[0].body.keys as object[])[0]).sort()).toEqual(['crv', 'kty', 'x']);
    expect(JSON.stringify(r.calls)).not.toContain(stored.private_key_pem.split('\n')[1]);
    expect(signatureAgentFor(WALLET, { home, nowSeconds: NOW })).toBe(`"https://${HOST}"`);
    // Not after it expired.
    expect(signatureAgentFor(WALLET, { home, nowSeconds: NOW + DIRECTORY_LIFETIME_SECONDS })).toBeNull();
    // Publishing again keeps the chosen host.
    await publishRequestDirectory(r.config, { host: 'atlas', nowSeconds: NOW });
    expect((await publishRequestDirectory(r.config, { nowSeconds: NOW })).host).toBe('atlas.provian.ai');
    expect(await removeRequestDirectory(r.config)).toEqual({ host: 'atlas.provian.ai', removed: true });
    expect(publishedDirectory(WALLET, { home })).toBeNull();
  });

  it('a rotated wallet stops naming the directory its old key published', async () => {
    const r = relay();
    await publishRequestDirectory(r.config, { nowSeconds: NOW });
    expect(forgetRequestDirectory(WALLET, home)).toBe(true);
    expect(signatureAgentFor(WALLET, { home, nowSeconds: NOW })).toBeNull();
    expect(forgetRequestDirectory(WALLET, home)).toBe(false);
  });

  it('a reply for another host or key is not a publication', async () => {
    const r = relay(() => ({ host: 'evil.provian.ai', keys: [] }));
    await expect(publishRequestDirectory(r.config)).rejects.toThrow('directory_reply_mismatch');
    expect(publishedDirectory(WALLET, { home })).toBeNull();
  });

  it('takes one name on provian.ai and nothing else', () => {
    expect([agentHostOf('Atlas'), agentHostOf('atlas.provian.ai'), defaultAgentHost(WALLET)]).toEqual(['atlas.provian.ai', 'atlas.provian.ai', HOST]);
    for (const bad of ['evil.com', 'a.b.provian.ai', 'under_score', '"x"', '']) expect(() => agentHostOf(bad)).toThrow();
    expect(() => defaultAgentHost('wallet_human_1')).toThrow('only an agent wallet');
  });

  it('a signed request covers Signature-Agent as a quoted string', async () => {
    const key = generateRequestKey();
    let seen: Record<string, string> = {};
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      seen = Object.fromEntries(new Headers(init?.headers).entries());
      return new Response('ok');
    }) as typeof fetch;
    const send = (signatureAgent: string | null) => signedFetch('https://gate.example.com/catalog', undefined, { requestKey: key, agentName: 'Provian-Test', signatureAgent, fetchFn, resolveHost: async () => ['93.184.216.34'] });
    await send(`"https://${HOST}"`);
    expect(seen['signature-agent']).toBe(`"https://${HOST}"`);
    expect(seen['signature-input']).toContain('"signature-agent"');
    const req = { method: 'GET', authority: 'gate.example.com', path: '/catalog', headers: seen };
    expect(verifySignedRequest(req, key.publicJwk)).toBe(true);
    expect(verifySignedRequest({ ...req, headers: { ...seen, 'signature-agent': '"https://other.provian.ai"' } }, key.publicJwk)).toBe(false);
    await send(null);
    expect(seen['signature-agent']).toBeUndefined();
  });

  it('the observer renews a directory in its last 30 days and never makes one', async () => {
    const r = relay();
    const publish = vi.fn(async () => ({} as never));
    const agent = { relayUrl: 'https://api.provian.ai', walletId: WALLET, apiKey: 'k', apiSecret: 's' };
    let now = NOW;
    const renewal = startDirectoryRenewal(agent, { publish, home, now: () => now * 1000 });
    expect(await renewal.check()).toBe(false);
    await publishRequestDirectory(r.config, { nowSeconds: NOW });
    expect(await renewal.check()).toBe(false);
    now = NOW + 31 * 86_400;
    expect(directoriesDueForRenewal(home, now)).toEqual([WALLET]);
    expect(await renewal.check()).toBe(true);
    expect(publish).toHaveBeenCalledTimes(1);
    renewal.stop();
  });
});
