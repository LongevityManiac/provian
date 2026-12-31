/**
 * MCP surface for device-bound and request-bound presentations, gate-written approvals and gate
 * outcomes. Every accepting path has the input that must flip it beside it: a challenge requiring
 * device binding refuses `present` with no relay call when there is no device statement.
 */
import { createHash, createPrivateKey, sign as edSign } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callProvianTool } from './tools';
import type { ToolContext } from './types';
import { challengeSigningString, type ChallengeEnvelope, type RequesterJwk } from './challenge';
import { jwkThumbprint } from './presentation';

const SEED = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const X = 'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg';
const ME = '0x5e645329ea23a84d6fb6006376f0b2b5e3b575f5';
const NOW = 1790000100;
const KEYS: RequesterJwk[] = [{ kty: 'OKP', crv: 'Ed25519', x: X, kid: 'k1' }];
const AUTH = { apiKey: 'pvn_live_' + 'a'.repeat(32), apiSecret: 'pvns_' + 'b'.repeat(64) };
const priv = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(SEED, 'hex')]), format: 'der', type: 'pkcs8' });

function envelope(require?: ChallengeEnvelope['require']): ChallengeEnvelope {
  const base = {
    v: 1, audience: 'gate.example.com', challenge: 'a'.repeat(64), issuedAt: 1790000000, expiresAt: 1790000900,
    requester: { type: 'domain' as const, id: 'gate.example.com', kid: 'k1' }, ...(require ? { require } : {}),
  };
  const sig = edSign(null, Buffer.from(challengeSigningString({ ...base, presenter: undefined }), 'utf8'), priv).toString('base64url');
  return { ...base, sig };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
interface Call { url: string; method: string; body: Record<string, unknown> | null }

function ctxWith(routes: (url: string) => Response | null, over: Partial<ToolContext> = {}) {
  const calls: Call[] = [];
  const signed: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
    return routes(url) ?? json(500, { error: 'unexpected ' + url });
  }) as unknown as typeof fetch;
  const ctx: ToolContext = {
    baseUrl: 'https://relay.test', fetchImpl, auth: AUTH, mode: 'local', fetchRequesterKeys: async () => KEYS,
    withLocalSovereignIdentity: (<T>(fn: (id: { address: string; walletId: string; pubkey: string; signEip191: (m: string) => string; signPop: (b: string) => string }) => T): T => fn({
      address: ME, walletId: 'wallet_aw_me', pubkey: 'ab'.repeat(64),
      signEip191: () => { throw new Error('unused'); }, signPop: (b) => { signed.push(b); return 'deadbeef'; },
    })) as ToolContext['withLocalSovereignIdentity'],
    ...over,
  };
  return { ctx, calls, signed };
}
const presentOk = (url: string) => (url.endsWith('/v1/agent/wallet/wallet_aw_me/present') ? json(200, { token: 'T' }) : null);
const presentArgs = (env: ChallengeEnvelope, extra: Record<string, unknown> = {}) => ({ wallet_id: 'wallet_aw_me', burn_id: 'c'.repeat(64), challenge_envelope: env, tier: 'pe_fact', pe_facts: [], ...extra });

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW * 1000); });
afterEach(() => { vi.useRealTimers(); });

describe('present — device statements', () => {
  it('RED: a challenge requiring device binding with no device here → device_binding_unavailable, no relay call, nothing signed', async () => {
    const { ctx, calls, signed } = ctxWith(presentOk, { hasDeviceStatementSource: () => false });
    const r = await callProvianTool('present', presentArgs(envelope({ device_binding: true })), ctx);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/device_binding_unavailable/);
    expect(calls).toHaveLength(0);
    expect(signed).toHaveLength(0);
  });

  it('with this machine\'s device, the statement rides on /present and commits to the exact binding signed', async () => {
    const produced: Array<{ walletId: string; binding: string }> = [];
    const { ctx, calls, signed } = ctxWith(presentOk, {
      hasDeviceStatementSource: () => true,
      produceDeviceStatement: (walletId, binding) => { produced.push({ walletId, binding }); return { v: 1, device_id: 'dev_1', scheme: 'secure_enclave_p256', binding_sha256: createHash('sha256').update(binding).digest('hex'), iat: NOW, signature: 'S' }; },
    });
    const r = await callProvianTool('present', presentArgs(envelope({ device_binding: true })), ctx);
    expect(r.isError).not.toBe(true);
    expect(produced).toEqual([{ walletId: 'wallet_aw_me', binding: signed[0] }]);
    expect((calls[0].body?.device_statement as Record<string, unknown>).binding_sha256).toBe(createHash('sha256').update(signed[0]).digest('hex'));
  });

  it('RED: the device does not sign → refused when binding is required (before signing, no relay call); presents unbound when binding is optional', async () => {
    const failing = { hasDeviceStatementSource: () => true, produceDeviceStatement: () => { throw new Error('locked'); } };
    const req = ctxWith(presentOk, failing);
    const refused = await callProvianTool('present', presentArgs(envelope({ device_binding: true })), req.ctx);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/device_binding_unavailable[\s\S]*nothing was signed or presented/);
    expect(req.calls).toHaveLength(0);
    expect(req.signed).toHaveLength(0);

    // Optional binding: hardware failure falls back to an unbound presentation.
    const opt = ctxWith(presentOk, failing);
    const fallback = await callProvianTool('present', presentArgs(envelope()), opt.ctx);
    expect(fallback.isError).not.toBe(true);
    expect(opt.calls).toHaveLength(1);
    expect(opt.signed).toHaveLength(1);
    expect(opt.calls[0].body?.device_statement).toBeUndefined();

    // Control: no hardware here at all → an ordinary request presents unbound.
    const b = ctxWith(presentOk, { hasDeviceStatementSource: () => false });
    const ok = await callProvianTool('present', presentArgs(envelope()), b.ctx);
    expect(ok.isError).not.toBe(true);
    expect(b.calls[0].body?.device_statement).toBeUndefined();
  });

  it('pre-signed mode: a supplied device_statement satisfies the requirement and rides verbatim', async () => {
    const { ctx, calls } = ctxWith(presentOk, { withLocalSovereignIdentity: undefined, mode: 'remote' });
    const st = { v: 1, device_id: 'dev_1', scheme: 'tpm2_quote', binding_sha256: 'f'.repeat(64), iat: NOW, tpm: { quote: 'q', signature: 's', ak_public: 'a' } };
    const r = await callProvianTool('present', presentArgs(envelope({ device_binding: true }), {
      agent_address: ME, iat: NOW, exp: NOW + 300, jti: 'pres_1', pop_signature: 'aa', pop_pubkey: 'bb'.repeat(64), device_statement: st,
    }), ctx);
    expect(r.isError).not.toBe(true);
    expect(calls[0].body?.device_statement).toEqual(st);
  });
});

describe('present — request key', () => {
  const jwk = { kty: 'OKP', crv: 'Ed25519', x: X };
  it('binds the thumbprint as the last binding line and sends the public JWK', async () => {
    const { ctx, calls, signed } = ctxWith(presentOk);
    await callProvianTool('present', presentArgs(envelope(), { request_key_jwk: jwk }), ctx);
    expect(signed[0].split('\n').at(-1)).toBe(`rkey=${jwkThumbprint(jwk as never)}`);
    expect(jwkThumbprint(jwk as never)).toBe('1IG2tMH7J2wbJZnOf8LJzQitKf7LMvoAElsuDMVM54Y');
    expect(calls[0].body?.request_key).toEqual({ jwk });
  });
  it('RED: a private member is refused before anything is signed', async () => {
    const { ctx, calls, signed } = ctxWith(presentOk);
    const r = await callProvianTool('present', presentArgs(envelope(), { request_key_jwk: { ...jwk, d: 'secret' } }), ctx);
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect(signed).toHaveLength(0);
  });
});

describe('check_challenge and verify_presentation', () => {
  it('check_challenge states the device-binding requirement', async () => {
    const { ctx } = ctxWith(() => null);
    const out = JSON.parse((await callProvianTool('check_challenge', { challenge_envelope: envelope({ device_binding: true }) }, ctx)).content[0].text);
    expect(out.requires_device_binding).toBe(true);
    const plain = JSON.parse((await callProvianTool('check_challenge', { challenge_envelope: envelope() }, ctx)).content[0].text);
    expect(plain.requires_device_binding).toBe(false);
  });
  it('verify_presentation forwards require_device_binding and expected_request_key_thumbprint', async () => {
    const { ctx, calls } = ctxWith((u) => (u.endsWith('/v1/present/verify') ? json(200, { valid: true, presentation_id: 'p1' }) : null));
    await callProvianTool('verify_presentation', { token: 't', audience: 'gate.example.com', challenge: 'a'.repeat(64), require_device_binding: true, expected_request_key_thumbprint: 'k'.repeat(43), accept_once: false }, ctx);
    expect(calls[0].body).toMatchObject({ require_device_binding: true, expected_request_key_thumbprint: 'k'.repeat(43) });
  });
});

describe('gate-written approvals and outcomes', () => {
  const GATE_ACTION = { v: 1, kind: 'provian-gate-action', gate: 'gate.example.com', kid: 'g', action_class: 'pay', text: 'Pay 40', fields: { a: 1 }, agent: { wallet_id: 'wallet_aw_me', address: ME }, approvers: { required: 1, from: ['linked_human'] }, nonce: 'n'.repeat(32), iat: 1, exp: 2, sig: 's' };
  it('request_human_approval carries gate_action verbatim (object or JSON string)', async () => {
    const { ctx, calls } = ctxWith((u) => (u.endsWith('/request-approval') ? json(201, { request: { request_id: 'apr_1' } }) : null));
    await callProvianTool('request_human_approval', { wallet_id: 'wallet_aw_me', gate_action: GATE_ACTION }, ctx);
    await callProvianTool('request_human_approval', { wallet_id: 'wallet_aw_me', gate_action: JSON.stringify(GATE_ACTION) }, ctx);
    expect(calls.map((c) => c.body)).toEqual([{ gate_action: GATE_ACTION }, { gate_action: GATE_ACTION }]);
  });
  it('RED: both, neither, or a non-object gate_action is refused with no relay call', async () => {
    const { ctx, calls } = ctxWith(() => json(201, {}));
    for (const args of [{ action_description: 'x', gate_action: GATE_ACTION }, {}, { gate_action: [1] }, { gate_action: '{bad' }, { gate_action: GATE_ACTION, subject_pe_id: 'pe_1' }]) {
      expect((await callProvianTool('request_human_approval', { wallet_id: 'wallet_aw_me', ...args }, ctx)).isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });
  it('get_approval_receipt reads by request id + action hash; unknown → found:false; RED malformed hash', async () => {
    const { ctx, calls } = ctxWith((u) => (u.includes('/v1/approvals/apr_1/receipt') ? json(200, { receipt: 'a.b.c' }) : u.includes('/v1/approvals/') ? json(404, {}) : null));
    const ok = JSON.parse((await callProvianTool('get_approval_receipt', { request_id: 'apr_1', action_sha256: 'e'.repeat(64) }, ctx)).content[0].text);
    expect(ok).toEqual({ found: true, receipt: 'a.b.c' });
    expect(calls[0].url).toContain(`action_sha256=${encodeURIComponent('sha256:' + 'e'.repeat(64))}`);
    expect(JSON.parse((await callProvianTool('get_approval_receipt', { request_id: 'apr_2', action_sha256: 'e'.repeat(64) }, ctx)).content[0].text)).toEqual({ found: false });
    const before = calls.length;
    expect((await callProvianTool('get_approval_receipt', { request_id: 'apr_1', action_sha256: 'nothex' }, ctx)).isError).toBe(true);
    expect(calls).toHaveLength(before);
  });
  it('list_outcomes and contest_outcome; RED: an empty statement is refused with no relay call', async () => {
    const { ctx, calls } = ctxWith((u) => (u.endsWith('/outcomes') ? json(200, { outcomes: [] }) : u.endsWith('/contest') ? json(201, { ok: true }) : null));
    await callProvianTool('list_outcomes', { wallet_id: 'wallet_aw_me' }, ctx);
    await callProvianTool('contest_outcome', { wallet_id: 'wallet_aw_me', outcome_id: 'go_1', statement: ' it was in scope ' }, ctx);
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', 'https://relay.test/v1/agent/wallet/wallet_aw_me/outcomes', null],
      ['POST', 'https://relay.test/v1/agent/wallet/wallet_aw_me/outcomes/go_1/contest', { statement: 'it was in scope' }],
    ]);
    expect((await callProvianTool('contest_outcome', { wallet_id: 'wallet_aw_me', outcome_id: 'go_1', statement: '  ' }, ctx)).isError).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

describe('a price named in the signed challenge', () => {
  const priced = () => envelope({ minimum_burn_atomic: '22500000000000000000' });
  it('check_challenge names it before anything is burned', async () => {
    const { ctx } = ctxWith(presentOk);
    const out = JSON.parse((await callProvianTool('check_challenge', { challenge_envelope: priced() }, ctx)).content[0].text) as Record<string, unknown>;
    expect(out).toMatchObject({ may_present: true, minimum_burn_atomic: '22500000000000000000', minimum_burn_pvt: '22.5' });
    expect(String(out.next_step)).toContain('burn at least 22.5 PVT');
    const free = JSON.parse((await callProvianTool('check_challenge', { challenge_envelope: envelope() }, ctx)).content[0].text) as Record<string, unknown>;
    expect(free.minimum_burn_pvt).toBeNull();
  });
  it('RED: present refuses a smaller burn without calling the relay; the exact amount goes out on the reputation tier', async () => {
    const { ctx, calls } = ctxWith(presentOk, { hasDeviceStatementSource: () => false });
    const args = (amount: string) => ({ wallet_id: 'wallet_aw_me', challenge_envelope: priced(), burn_tx_hash: '0x' + 'ab'.repeat(32), burn_amount_atomic: amount });
    const low = await callProvianTool('present', args('15000000000000000000'), ctx);
    expect(low.isError).toBe(true); expect(low.content[0].text).toMatch(/at least 22\.5 PVT/); expect(calls).toHaveLength(0);
    expect((await callProvianTool('present', args('22500000000000000000'), ctx)).isError).not.toBe(true);
    expect(calls[0].body?.tier).toBe('reputation');
  });
});
