/**
 * The README's signedFetch composition against a resource whose signed challenge names a return
 * address: the request-bound presentation is delivered by the signed retry alone, so the gate sees
 * it once (at the resource), never first at the return address where it would be spent.
 *
 * RED controls: the same challenge answered WITHOUT a request key is still sent to the return
 * address on its own, and `deliver: true` still forces it for a request-bound one.
 */
import { describe, expect, it, vi } from 'vitest';
import { CommonsInstitutions } from './commons-institutions';
import { createSignedFetch, PRESENTATION_HEADER } from './http-signature';
import { generateRequesterKey, signChallengeEnvelope, type ChallengeEnvelope } from './challenge';
import { burnIdForTx } from './presentation';
import { generateRequestKey, loadOrCreateRequestKey } from './request-key';
import fs from 'fs';
import os from 'os';
import path from 'path';

const NOW = 1_790_000_100;
const KEY = 'a'.repeat(64);
const RPC = 'https://base-rpc.test';
const WALLET = 'wallet_aw_testme01';
const BURN_TX = '0x' + 'be'.repeat(32);
const GATE_KEY = generateRequesterKey({ kid: 'k1' });
const RETURN_URL = 'https://gate.example.com/gates/resource/decide';
const fetchRequesterKeys = async () => [GATE_KEY.publicJwk];
const b64url = (o: unknown): string => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');

function gateChallenge(): ChallengeEnvelope {
  return signChallengeEnvelope({
    audience: 'gate.example.com', challenge: 'z'.repeat(64), issuedAt: NOW - 10, expiresAt: NOW + 600,
    requester: { type: 'domain', id: 'gate.example.com', kid: 'k1' }, return: RETURN_URL,
  }, GATE_KEY.privateKeyPem);
}

/** One fetch for the relay, the resource and its return address. Records what each one saw. */
function world() {
  const decidePosts: string[] = [];
  const resourceTokens: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    if (url.host === 'relay.test') {
      if (url.pathname.endsWith('/present/preflight')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (url.pathname.endsWith('/present')) return new Response(JSON.stringify({ tier: 'pe_fact', presentation: {}, token: 'TOKEN-ONE-USE' }), { status: 200 });
      return new Response('{}', { status: 404 });
    }
    if (url.toString() === RETURN_URL) {
      decidePosts.push(String(init?.body));
      return new Response(JSON.stringify({ decision: 'allow' }), { status: 200 });
    }
    if (url.pathname === '/resource') {
      const token = headers[PRESENTATION_HEADER];
      if (token) {
        // The gate spends a token once: a token it already decided at /decide is refused here.
        const spent = decidePosts.some((b) => b.includes(token));
        resourceTokens.push(token);
        return spent ? new Response(JSON.stringify({ error: 'already_used' }), { status: 403 }) : new Response('resource', { status: 200 });
      }
      const env = gateChallenge();
      return new Response(JSON.stringify({ error: 'presentation_required' }), {
        status: 401, headers: { 'www-authenticate': `Provian challenge="${b64url(env)}"`, 'provian-challenge': b64url(env) },
      });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const institutions = new CommonsInstitutions({
    relayUrl: 'https://relay.test', walletId: WALLET, apiKey: 'pvn_live_abc', apiSecret: 'pvns_' + 'x'.repeat(64),
    fetch: fetchFn, deviceStatementSource: null, sessionId: undefined,
  });
  vi.spyOn(institutions, 'presentationFloorAtomic').mockResolvedValue(5n * 10n ** 18n);
  const burn = vi.spyOn(institutions, 'sendBurn').mockImplementation(async (p: { amountAtomic: string | bigint }) =>
    ({ txHash: BURN_TX, burnId: burnIdForTx('base', BURN_TX), amountAtomic: String(p.amountAtomic), chain: 'base' as const }));
  return { fetchFn, institutions, decidePosts, resourceTokens, burn };
}

describe('signedFetch with a return-enabled challenge (the README example)', () => {
  it('a request-bound presentation is NOT sent to the return address; the signed retry carries it, and the resource admits it', async () => {
    const w = world();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-rk-'));
    const requestKey = loadOrCreateRequestKey(WALLET, { home });
    const privateKeyHex = KEY;
    const rpcUrl = RPC;
    // The README callback, word for word, plus the offline seams (requester keys and clock).
    const fetchSigned = createSignedFetch({
      requestKey,
      present: async (env, { requestKey }) =>
        w.institutions.respondToChallenge(env, { privateKeyHex, rpcUrl, requestKey, fetchRequesterKeys, nowSeconds: NOW }),
      fetchRequesterKeys, fetchFn: w.fetchFn, nowSeconds: () => NOW,
    });
    const res = await fetchSigned('https://gate.example.com/resource');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('resource');
    expect(w.decidePosts).toHaveLength(0);
    expect(w.resourceTokens).toEqual(['TOKEN-ONE-USE']);
    expect(w.burn).toHaveBeenCalledTimes(1);
  });

  it('RED: the same challenge answered without a request key goes to the return address on its own', async () => {
    const w = world();
    const out = await w.institutions.respondToChallenge(gateChallenge(), { privateKeyHex: KEY, rpcUrl: RPC, fetchRequesterKeys, nowSeconds: NOW });
    expect(w.decidePosts).toHaveLength(1);
    expect(JSON.parse(w.decidePosts[0])).toEqual({ token: 'TOKEN-ONE-USE' });
    expect(out.delivery).toMatchObject({ delivered: true, decision: 'allow', repeat: false });
  });

  it('RED: deliver: true still sends a request-bound presentation to the return address (and the resource then refuses it as spent)', async () => {
    const w = world();
    const requestKey = generateRequestKey();
    const fetchSigned = createSignedFetch({
      agentName: 'Provian-Test', requestKey,
      present: async (env, { requestKey }) =>
        w.institutions.respondToChallenge(env, { privateKeyHex: KEY, rpcUrl: RPC, requestKey, deliver: true, fetchRequesterKeys, nowSeconds: NOW }),
      fetchRequesterKeys, fetchFn: w.fetchFn, nowSeconds: () => NOW,
    });
    const res = await fetchSigned('https://gate.example.com/resource');
    expect(w.decidePosts).toHaveLength(1);
    expect(res.status).toBe(403);
  });
});
