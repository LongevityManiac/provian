/**
 * CLI: device binding, request keys, gate-written approvals and gate outcomes.
 * Refusals sit beside a control through the same seam (the burn spy, the relay fetch).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  CommonsInstitutions,
  deriveAddressFromPrivateKey,
  generateRequestKey,
  generateRequesterKey,
  requesterWellKnownDocument,
  signDomainChallenge,
  type CommonsInstitutionsConfig,
  type FetchRequesterKeys,
  type VerifyPresentationOptions,
} from '@provian/agent-sdk';
import { challengePricePvt, cmdCheckChallenge, cmdRespond, cmdVerifyPresentation, type PresentationCliDeps } from './presentation-commands';
import { cmdApprovalReceipt, cmdContestOutcome, cmdOutcomes, cmdRequestApproval, readGateAction } from './commons-institutions-commands';

const AGENT_KEY = 'a'.repeat(64);
const MY_ADDR = deriveAddressFromPrivateKey(AGENT_KEY).toLowerCase();
const DOMAIN = 'gate.example.com';
const ENV_KEYS = ['PROVIAN_API_KEY', 'PROVIAN_API_SECRET', 'PROVIAN_AGENT_WALLET_ID', 'PROVIAN_RELAY_URL', 'PROVIAN_AGENT_PRIVATE_KEY'];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.PROVIAN_API_KEY = 'pvn_live_test';
  process.env.PROVIAN_API_SECRET = 'pvns_test';
  process.env.PROVIAN_AGENT_WALLET_ID = 'wallet_aw_me';
  process.env.PROVIAN_RELAY_URL = 'https://relay.invalid';
  process.env.PROVIAN_AGENT_PRIVATE_KEY = AGENT_KEY;
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  vi.restoreAllMocks();
});

const requesterKey = generateRequesterKey({ kid: 'k1' });
const fetchRequesterKeys: FetchRequesterKeys = async () => requesterWellKnownDocument([requesterKey.publicJwk]).keys;
function challenge(requireBinding: boolean) {
  const now = Math.floor(Date.now() / 1000);
  return signDomainChallenge({
    domain: DOMAIN, kid: 'k1', privateKeyPem: requesterKey.privateKeyPem, challenge: crypto.randomBytes(32).toString('hex'),
    issuedAt: now, expiresAt: now + 900, presenter: MY_ADDR, ...(requireBinding ? { require: { device_binding: true as const } } : {}),
  });
}
function quietDeps(extra: Partial<PresentationCliDeps> = {}): Partial<PresentationCliDeps> {
  return { log: () => undefined, isInteractive: () => false, fetchRequesterKeys, ...extra };
}
function bankHarness(source: CommonsInstitutionsConfig['deviceStatementSource']) {
  const relayFetch = vi.fn(async (url: unknown) => String(url).endsWith('/present/preflight') ? new Response('{"ok":true}', { status: 200 }) : new Response('{}', { status: 500 }));
  const burn = vi.fn(async (p: { amountAtomic: string | bigint }) => ({ burnId: 'burn_1', txHash: '0xtx', amountAtomic: String(p.amountAtomic), chain: 'base' as const }));
  const present = vi.fn(async () => ({ tier: 'pe_fact' as const, presentation: {}, token: 'tok_1' }));
  const makeInstitutions = (cfg: CommonsInstitutionsConfig): CommonsInstitutions => {
    const bank = new CommonsInstitutions({ ...cfg, fetch: relayFetch as unknown as typeof fetch, deviceStatementSource: source });
    vi.spyOn(bank, 'sendBurn').mockImplementation(burn as unknown as CommonsInstitutions['sendBurn']);
    vi.spyOn(bank, 'present').mockImplementation(present as unknown as CommonsInstitutions['present']);
    vi.spyOn(bank, 'presentationFloorAtomic').mockResolvedValue(15n * 10n ** 18n);
    return bank;
  };
  return { makeInstitutions, burn, present };
}
const base = { 'rpc-url': 'https://rpc.invalid', tier: 'reputation', yes: true } as Record<string, string | boolean>;

describe('respond — device binding and the request key', () => {
  it('RED: a challenge requiring device binding with no device → device_binding_unavailable, never burns', async () => {
    const h = bankHarness(null);
    const r = await cmdRespond({ ...base, 'challenge-json': JSON.stringify(challenge(true)) }, {}, quietDeps({ makeInstitutions: h.makeInstitutions }));
    expect(r).toMatchObject({ status: 'error' });
    expect(String((r as { error: string }).error)).toMatch(/device_binding_unavailable/);
    expect(h.burn).not.toHaveBeenCalled();
    expect(h.present).not.toHaveBeenCalled();
  });

  it('control: the same challenge with a device source burns and presents', async () => {
    const h = bankHarness({ deviceId: 'dev_1', scheme: 'secure_enclave_p256', sign: async () => ({ signature: Buffer.alloc(64).toString('base64url') }) });
    const r = await cmdRespond({ ...base, 'challenge-json': JSON.stringify(challenge(true)) }, {}, quietDeps({ makeInstitutions: h.makeInstitutions }));
    expect(r).toMatchObject({ status: 'ok', token: 'tok_1' });
    expect(h.burn).toHaveBeenCalledTimes(1);
  });

  it('--request-key binds this wallet\'s request key and prints its thumbprint', async () => {
    const h = bankHarness(null);
    const rk = generateRequestKey();
    const r = await cmdRespond({ ...base, 'challenge-json': JSON.stringify(challenge(false)), 'request-key': true }, {}, quietDeps({ makeInstitutions: h.makeInstitutions, requestKey: () => rk }));
    expect(r).toMatchObject({ status: 'ok', request_key_thumbprint: rk.thumbprint });
    expect((h.present.mock.calls[0] as unknown as [Record<string, unknown>])[0].requestKey).toBe(rk);
  });

  it('check-challenge states the requirement', async () => {
    const r = await cmdCheckChallenge({ 'challenge-json': JSON.stringify(challenge(true)) }, {}, quietDeps());
    expect(r).toMatchObject({ status: 'ok', requires_device_binding: true, burned: false });
  });
});

describe('verify — gate facts', () => {
  it('passes --require-device-binding and --request-key-thumbprint and prints the facts', async () => {
    let seen: VerifyPresentationOptions | undefined;
    const verifyToken = vi.fn(async (_t: unknown, o: VerifyPresentationOptions) => {
      seen = o;
      return { valid: true as const, tier: 'pe_fact' as const, payload: {} as never, onchainChecked: true, presentationId: 'p', presenterAddress: MY_ADDR, sub: null, requester: null, challengeExpiresAt: null,
        device: { bound: true as const, scheme: 'tpm2_quote' as const, non_exportability: 'attested' as const, continuity_days: 3, witnessed_share_bps: 10000, bound_via: 'registration' as const }, sessionContent: 'tainted' as const, requestKeyThumbprint: 't'.repeat(43), standingHandle: 'h' };
    });
    const dir = mkdtempSync(join(tmpdir(), 'provian-cli-gh-'));
    const r = await cmdVerifyPresentation({ token: 'tok', audience: 'a', challenge: 'c'.repeat(32), 'require-device-binding': true, 'request-key-thumbprint': 't'.repeat(43), 'seen-store': join(dir, 's.json') }, {}, quietDeps({ verifyToken: verifyToken as unknown as PresentationCliDeps['verifyToken'] }));
    expect(seen).toMatchObject({ requireDeviceBinding: true, expectedRequestKeyThumbprint: 't'.repeat(43) });
    expect(r).toMatchObject({ status: 'ok', device: { bound: true, scheme: 'tpm2_quote' }, session_content: 'tainted', request_key_thumbprint: 't'.repeat(43), standing_handle: 'h' });
  });
  it('RED: a refusal (device_binding_required) exits as an error', async () => {
    const verifyToken = vi.fn(async () => ({ valid: false as const, reason: 'device_binding_required' as const }));
    const r = await cmdVerifyPresentation({ token: 'tok', audience: 'a', challenge: 'c'.repeat(32), 'require-device-binding': true, 'accept-again': true }, {}, quietDeps({ verifyToken: verifyToken as unknown as PresentationCliDeps['verifyToken'] }));
    expect(r).toMatchObject({ status: 'error', valid: false, reason: 'device_binding_required' });
  });
});

describe('gate-written approvals and outcomes', () => {
  const GATE_ACTION = { v: 1, kind: 'provian-gate-action', gate: DOMAIN, kid: 'g', text: 'Pay 40', sig: 's' };
  function stubFetch(routes: Record<string, { status?: number; body: unknown }>) {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: String(init?.method ?? 'GET'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const r = Object.entries(routes).find(([p]) => url.split('?')[0].endsWith(p))?.[1];
      return r ? new Response(JSON.stringify(r.body), { status: r.status ?? 200 }) : new Response('{}', { status: 404 });
    }));
    return calls;
  }
  afterEach(() => { vi.unstubAllGlobals(); });

  it('readGateAction takes inline JSON, @file or a path; RED: a non-object is refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'provian-cli-ga-'));
    const file = join(dir, 'action.json');
    writeFileSync(file, JSON.stringify(GATE_ACTION));
    expect(readGateAction(JSON.stringify(GATE_ACTION))).toEqual(GATE_ACTION);
    expect(readGateAction(`@${file}`)).toEqual(GATE_ACTION);
    expect(readGateAction(file)).toEqual(GATE_ACTION);
    writeFileSync(file, '[1,2]');
    expect(() => readGateAction(file)).toThrow(/JSON object/);
  });

  it('RED: --gate-action with --description is refused before any request', async () => {
    const calls = stubFetch({});
    const r = await cmdRequestApproval({ 'gate-action': JSON.stringify(GATE_ACTION), description: 'x' });
    expect(JSON.stringify(r)).toMatch(/exclusive/);
    expect(calls).toHaveLength(0);
  });

  it('approval-receipt, outcomes and contest-outcome reach their routes', async () => {
    const calls = stubFetch({
      '/v1/approvals/apr_1/receipt': { body: { receipt: 'a.b.c' } },
      '/v1/agent/wallet/wallet_aw_me/outcomes': { body: { outcomes: [{ outcome_id: 'go_1' }] } },
      '/v1/agent/wallet/wallet_aw_me/outcomes/go_1/contest': { status: 201, body: { ok: true } },
    });
    expect(await cmdApprovalReceipt({ request: 'apr_1', 'action-sha256': 'sha256:' + 'e'.repeat(64) })).toEqual({ found: true, receipt: 'a.b.c' });
    expect(await cmdOutcomes({})).toEqual({ outcomes: [{ outcome_id: 'go_1' }], next_cursor: null });
    expect(await cmdContestOutcome({ outcome: 'go_1', statement: 'in scope' })).toEqual({ ok: true });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET', 'POST']);
  });
});

describe('the price a challenge names', () => {
  it('reads in PVT, and is absent when the challenge names none', () => {
    const env = challenge(false); const priced = (atomic: string) => ({ ...env, require: { minimum_burn_atomic: atomic } }) as typeof env;
    expect(challengePricePvt(env)).toBeNull();
    expect(challengePricePvt(priced('25000000000000000000'))).toBe('25');
    expect(challengePricePvt(priced('22500000000000000000'))).toBe('22.5');
    expect(challengePricePvt(priced('1'))).toBe('0.000000000000000001');
  });
});
