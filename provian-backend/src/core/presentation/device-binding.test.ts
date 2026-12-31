/**
 * Device-bound and request-bound presentations — relay issuance + verifier, with RED controls.
 *
 * Every guard is shown failing on a violating input beside a passing twin:
 * - a statement whose binding hash, device owner, status, key or signature does not match is refused
 *   BEFORE the burn is consumed (the consumption ledger stays empty);
 * - a signed challenge that requires device binding refuses an unbound presentation unconsumed;
 * - a Mac Secure Enclave key is stated `asserted`, an attested Android key `attested`;
 * - an unapproved key rotation clips continuity; an approved one carries it;
 * - the request key's thumbprint is bound into the PoP, and the verifier refuses a different key;
 * - a pe_fact payload whose gate facts differ from the co-sign is refused.
 */
import crypto from 'crypto';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { ethers } from 'ethers';

import {
  presentationBindingString,
  claimsDigest,
  buildPeFactCosignPayload,
  type Presentation,
  type PresenterPop,
} from './types';
import { canonicalReputationDirective, type DisclosureDirective } from './disclosure';
import { verifyPresentation } from './verify';
import { loadPresentationSigningKey, signPeFactCosign } from './signer';
import { STANDING_ALWAYS_PRESENT_FIELDS } from './vocabulary-fields';
import type { CommerceAttestationPublicJwk } from './jws-key-material';
import { signChallengeEnvelope, type ChallengeEnvelope } from './challenge';
import { bindingSha256, deviceStatementMessage, parseDeviceStatement, type DeviceStatementCore } from './device-statement';
import { computeContinuity, continuityFloorMs } from './device-continuity';
import { jwkThumbprint } from './request-key';
import { deviceRef, presenterHandle } from '../standing-feed/handles';
import { hashEnvelopeHashLeaf } from '../pvt/merkle';

jest.mock('../meter/meter-fact-proof', () => ({
  ...jest.requireActual<typeof import('../meter/meter-fact-proof')>('../meter/meter-fact-proof'),
  proveMeterFact: jest.fn(),
}));
import { preflightPresentationFromRequest, producePresentationFromRequest, type PresenterPrincipal } from './service';

// ─── keys ────────────────────────────────────────────────────────────────────
function makeEd25519Env(kid = 'test-presentation-key-1') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'jwk' }) as { x: string; d: string };
  const pub = publicKey.export({ format: 'jwk' }) as { x: string };
  return {
    env: {
      ATTESTATION_SIGNING_KEY: JSON.stringify({ kty: 'OKP', crv: 'Ed25519', kid, x: priv.x, d: priv.d }),
      STANDING_FEED_HANDLE_SECRET: 'ab'.repeat(32),
    } as Record<string, string>,
    publicKeys: [{ kty: 'OKP', crv: 'Ed25519', kid, x: pub.x, use: 'sig', alg: 'EdDSA', key_ops: ['verify'] }] as CommerceAttestationPublicJwk[],
  };
}
function makeAgentSigner() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const pubkeyHex = Buffer.from(jwk.x, 'base64url').toString('hex').padStart(64, '0') + Buffer.from(jwk.y, 'base64url').toString('hex').padStart(64, '0');
  const address = ethers.computeAddress(`0x04${pubkeyHex}`).toLowerCase();
  return { pubkeyHex, address, sign: (msg: string) => { const s = crypto.createSign('SHA256'); s.update(msg); return s.sign(privateKey, 'hex'); } };
}
function makeDeviceKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const hex = '04' + Buffer.from(jwk.x, 'base64url').toString('hex').padStart(64, '0') + Buffer.from(jwk.y, 'base64url').toString('hex').padStart(64, '0');
  return { publicKeyHex: hex, sign: (msg: string) => crypto.sign('sha256', Buffer.from(msg, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url') };
}
function makeRequestKey() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string };
  return { kty: 'OKP' as const, crv: 'Ed25519' as const, x: jwk.x };
}

// ─── fake Firestore with getAll ──────────────────────────────────────────────
type Row = Record<string, unknown>;
type Store = Map<string, Map<string, Row>>;
function coll(store: Store, name: string): Map<string, Row> {
  let c = store.get(name);
  if (!c) { c = new Map(); store.set(name, c); }
  return c;
}
class FakeDocRef {
  constructor(private store: Store, readonly collection: string, readonly id: string) {}
  async get() { const row = coll(this.store, this.collection).get(this.id); return { exists: row !== undefined, id: this.id, data: () => (row ? { ...row } : undefined) }; }
  set(data: Row): void { coll(this.store, this.collection).set(this.id, { ...data }); }
  create(data: Row): void {
    const c = coll(this.store, this.collection);
    if (c.has(this.id)) { const e = new Error('ALREADY_EXISTS') as Error & { code: number }; e.code = 6; throw e; }
    c.set(this.id, { ...data });
  }
}
class FakeQuery {
  constructor(private store: Store, private collection: string, private constraints: [string, unknown][] = [], private lim = Infinity) {}
  where(f: string, _op: string, v: unknown): FakeQuery { return new FakeQuery(this.store, this.collection, [...this.constraints, [f, v]], this.lim); }
  limit(n: number): FakeQuery { return new FakeQuery(this.store, this.collection, this.constraints, n); }
  orderBy(): FakeQuery { return this; }
  private rows() { let rows = [...coll(this.store, this.collection).entries()]; for (const [f, v] of this.constraints) rows = rows.filter(([, d]) => d[f] === v); return rows.slice(0, this.lim); }
  async get() { const rows = this.rows(); return { empty: rows.length === 0, size: rows.length, docs: rows.map(([id, d]) => ({ id, data: () => ({ ...d }) })) }; }
}
function makeDb(store: Store) {
  return {
    collection: (name: string) => ({
      doc: (id: string) => new FakeDocRef(store, name, id),
      where: (f: string, op: string, v: unknown) => new FakeQuery(store, name).where(f, op, v),
    }),
    getAll: async (...refs: FakeDocRef[]) => Promise.all(refs.map((r) => r.get())),
    runTransaction: async (fn: (txn: unknown) => Promise<unknown>) =>
      fn({ get: (r: FakeDocRef) => r.get(), create: (r: FakeDocRef, d: Row) => r.create(d), set: (r: FakeDocRef, d: Row) => r.set(d) }),
  } as unknown as import('firebase-admin/firestore').Firestore;
}

const BURN = 'b'.repeat(64);
const FLOOR_15 = (15n * 10n ** 18n).toString();
const CHAL = 'c'.repeat(64);
const DAY = 86_400_000;
const STANDING_ZERO = Object.fromEntries(STANDING_ALWAYS_PRESENT_FIELDS.map((f) => [f, 0]));
const VOCAB = { 'work.total': 10, ...STANDING_ZERO };

let store: Store;
let ed: ReturnType<typeof makeEd25519Env>;
let agent: ReturnType<typeof makeAgentSigner>;
let device: ReturnType<typeof makeDeviceKey>;
let now: number;

function seedBurn(): void {
  coll(store, 'pvt_burn_records').set(BURN, { tx_hash: '0x1', chain: 'base', wallet_id: 'aw1', burner_address: agent.address, amount_atomic: FLOOR_15, status: 'recorded', verified: true });
}
function seedDevice(over: Row = {}): void {
  coll(store, 'devices').set('dev_1', {
    owner_type: 'agent', owner_wallet_id: 'aw1', owner_user_id: 'agent1', status: 'active',
    signing_method: 'secure_enclave_p256', signing_public_key: device.publicKeyHex.replace(/^04/, '04'),
    created_at: now * 1000 - 40 * DAY, ...over,
  });
  coll(store, 'meter_device_tips_v1').set('dev_1', { device_id: 'dev_1', actor_id: 'agent1', witnessed_acts: 30 });
}
const consumed = (): boolean => coll(store, 'burn_consumptions').has(BURN);

interface Opts {
  directive?: DisclosureDirective;
  statement?: 'valid' | 'none' | 'wrong_binding' | 'bad_sig' | Partial<DeviceStatementCore>;
  session?: DeviceStatementCore['session'];
  requestKey?: ReturnType<typeof makeRequestKey>;
  envelope?: ChallengeEnvelope;
  fetchRequesterKeys?: (d: string) => Promise<{ kty: string; crv?: string; x?: string; kid: string }[]>;
  preflight?: boolean;
}
async function present(opts: Opts = {}) {
  seedBurn();
  const directive = opts.directive ?? { redact: [], predicates: [] };
  const env = opts.envelope;
  const iat = now;
  const exp = now + 300;
  const requester = env?.requester ? { type: 'domain' as const, id: env.requester.id } : undefined;
  const binding = presentationBindingString({
    tier: 'reputation', presenter_address: agent.address, aud: env?.audience ?? 'gate.example', chal: env?.challenge ?? CHAL,
    iat, exp, jti: 'j1', burn_id: BURN,
    claims_digest: claimsDigest({ tier: 'reputation', reputation_directive: canonicalReputationDirective(directive) }),
    ...(requester && env?.expiresAt !== undefined ? { requester, chal_exp: env.expiresAt } : {}),
    ...(opts.requestKey ? { request_key_thumbprint: jwkThumbprint(opts.requestKey) } : {}),
  });
  const pop: PresenterPop = { scheme: 'ecdsa_sha256_secp256k1', signature: agent.sign(binding), pubkey: agent.pubkeyHex };
  const body: Record<string, unknown> = {
    tier: 'reputation', burn_id: BURN, audience: env?.audience ?? 'gate.example', challenge: env?.challenge ?? CHAL, iat, exp, jti: 'j1', pop,
    disclosure: canonicalReputationDirective(directive),
  };
  if (env) body.challenge_envelope = env;
  if (opts.requestKey) body.request_key = { jwk: opts.requestKey };
  const kind = opts.statement ?? 'valid';
  if (kind !== 'none') {
    const core: DeviceStatementCore = {
      v: 1, device_id: 'dev_1', scheme: 'secure_enclave_p256',
      binding_sha256: kind === 'wrong_binding' ? bindingSha256(binding + 'x') : bindingSha256(binding),
      iat: now, ...(opts.session ? { session: opts.session } : {}),
      ...(typeof kind === 'object' ? kind : {}),
    };
    const sig = kind === 'bad_sig' ? device.sign(deviceStatementMessage(core) + 'x') : device.sign(deviceStatementMessage(core));
    body.device_statement = { ...core, signature: sig };
  }
  const principal: PresenterPrincipal = { kind: 'agent', walletId: 'aw1', address: agent.address, peOwnerUserId: 'agent1', publicKeyHex: agent.pubkeyHex, standing: {} };
  const deps = { db: makeDb(store), env: ed.env, vocabulary: async () => VOCAB, nowSecondsForTest: now, ...(opts.fetchRequesterKeys ? { fetchRequesterKeys: opts.fetchRequesterKeys } : {}) } as never;
  if (opts.preflight) return (await preflightPresentationFromRequest(deps, principal, body)) as unknown as Awaited<ReturnType<typeof producePresentationFromRequest>>;
  return producePresentationFromRequest(deps, principal, body);
}

beforeEach(() => {
  store = new Map();
  ed = makeEd25519Env();
  agent = makeAgentSigner();
  device = makeDeviceKey();
  now = Math.floor(Date.now() / 1000);
});

describe('device statement at issuance', () => {
  it('no statement: the presentation says plainly it is not device-bound, session content unknown', async () => {
    const r = await present({ statement: 'none' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.presentation.payload.device).toEqual({ bound: false });
    expect(r.presentation.payload.session_content).toBe('unknown');
    expect(r.presentation.payload.reputation?.facts['device.bound']).toBe(0);
    expect(r.presentation.payload.standing_handle).toBe(presenterHandle(Buffer.from('ab'.repeat(32), 'hex'), 'aw1', 0));
  });

  it('a Mac Secure Enclave statement binds the device, states asserted non-exportability and continuity', async () => {
    seedDevice();
    coll(store, 'devices').set('dev_2', { owner_type: 'agent', owner_wallet_id: 'aw1', status: 'active', created_at: 0 });
    coll(store, 'meter_device_tips_v1').set('dev_2', { witnessed_acts: 10 });
    const r = await present({ session: { ref_sha256: 'd'.repeat(64), content: 'clean', origins_seen: 3, origins_unwitnessed: 0 } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const d = r.presentation.payload.device;
    expect(d).toEqual({
      bound: true, scheme: 'secure_enclave_p256', non_exportability: 'asserted', continuity_days: 40,
      witnessed_share_bps: 7500, bound_via: 'registration', device_ref: deviceRef(Buffer.from('ab'.repeat(32), 'hex'), 'dev_1'),
    });
    expect(r.presentation.payload.session_content).toBe('clean');
    expect(r.presentation.payload.reputation?.facts['device.non_exportability']).toBe(1);
    expect(consumed()).toBe(true);
    // The verifier accepts it under a device-binding requirement.
    const v = await verifyPresentation(r.presentation, { publicKeys: ed.publicKeys, expectedAudience: 'gate.example', expectedChallenge: CHAL, requireDeviceBinding: true });
    expect(v.valid).toBe(true);
  });

  it('a TPM-resident key a bearer device registered binds the device and is stated asserted, never attested', async () => {
    seedDevice({ signing_method: 'bearer', signing_public_key: undefined, hardware_key: { scheme: 'tpm_p256', public_key: device.publicKeyHex } });
    const r = await present({ statement: { scheme: 'tpm_p256' } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.presentation.payload.device).toMatchObject({ bound: true, scheme: 'tpm_p256', non_exportability: 'asserted' });
    const v = await verifyPresentation(r.presentation, { publicKeys: ed.publicKeys, expectedAudience: 'gate.example', expectedChallenge: CHAL, requireDeviceBinding: true });
    expect(v.valid).toBe(true);
  });

  it('RED: a tpm_p256 statement from a device whose key is a Secure Enclave key, or with no TPM key on file, is refused, burn unconsumed', async () => {
    seedDevice({ signing_method: 'bearer', signing_public_key: undefined, hardware_key: { scheme: 'secure_enclave_p256', public_key: device.publicKeyHex } });
    const r1 = await present({ statement: { scheme: 'tpm_p256' } });
    expect(!r1.ok && r1.reason).toBe('device_hardware_key_not_registered');
    seedDevice();
    const r2 = await present({ statement: { scheme: 'tpm_p256' } });
    expect(!r2.ok && r2.reason).toBe('device_hardware_key_not_registered');
    expect(consumed()).toBe(false);
  });

  it('RED: a Secure Enclave statement cannot use a key registered as tpm_p256', async () => {
    seedDevice({ signing_method: 'bearer', signing_public_key: undefined, hardware_key: { scheme: 'tpm_p256', public_key: device.publicKeyHex } });
    const r = await present();
    expect(!r.ok && r.reason).toBe('device_key_mismatch');
    expect(consumed()).toBe(false);
  });

  it('an Android key attested at a hardware level is stated attested', async () => {
    seedDevice({ attestation_evidence: { method: 'android_key_attestation', security_level: 'StrongBox', boot_state: 'Verified', verified_at: 1 } });
    const r = await present({ statement: { scheme: 'android_key' } });
    expect(r.ok && r.presentation.payload.device).toMatchObject({ bound: true, non_exportability: 'attested', scheme: 'android_key' });
  });

  it('RED: android_key claimed by a device with no key attestation is refused, burn unconsumed', async () => {
    seedDevice();
    const r = await present({ statement: { scheme: 'android_key' } });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toBe('device_key_mismatch');
    expect(consumed()).toBe(false);
  });

  it('RED: a statement committed to a different binding is refused, burn unconsumed', async () => {
    seedDevice();
    const r = await present({ statement: 'wrong_binding' });
    expect(!r.ok && r.reason).toBe('device_statement_binding_mismatch');
    expect(consumed()).toBe(false);
  });

  it('RED: a bad device signature is refused, burn unconsumed', async () => {
    seedDevice();
    const r = await present({ statement: 'bad_sig' });
    expect(!r.ok && r.reason).toBe('device_statement_signature_invalid');
    expect(consumed()).toBe(false);
  });

  it("RED: another wallet's device is refused 403, burn unconsumed", async () => {
    seedDevice({ owner_wallet_id: 'someone-else' });
    const r = await present();
    expect(!r.ok && r.status).toBe(403);
    expect(!r.ok && r.reason).toBe('device_not_presenters');
    expect(consumed()).toBe(false);
  });

  it('RED: a revoked device is refused, burn unconsumed', async () => {
    seedDevice({ status: 'revoked' });
    const r = await present();
    expect(!r.ok && r.reason).toBe('device_revoked');
    expect(consumed()).toBe(false);
  });

  it('the pre-burn preflight verifies a statement: a live device passes; RED: a revoked one is refused before any burn', async () => {
    seedDevice();
    expect(await present({ preflight: true })).toEqual({ ok: true });
    seedDevice({ status: 'revoked' });
    const r = await present({ preflight: true });
    expect(!r.ok && r.reason).toBe('device_revoked');
    expect(consumed()).toBe(false);
  });

  it('RED: a stale statement is refused', async () => {
    seedDevice();
    const r = await present({ statement: { iat: now - 3600 } });
    expect(!r.ok && r.reason).toBe('device_statement_stale');
  });

  it('RED: a session reported clean while naming an unwitnessed origin is malformed', () => {
    expect(parseDeviceStatement({ v: 1, device_id: 'dev_1', scheme: 'secure_enclave_p256', binding_sha256: 'a'.repeat(64), iat: 1, signature: 'x',
      session: { ref_sha256: 'd'.repeat(64), content: 'clean', origins_seen: 2, origins_unwitnessed: 1 } })).toBeNull();
    expect(parseDeviceStatement({ v: 1, device_id: 'dev_1', scheme: 'secure_enclave_p256', binding_sha256: 'a'.repeat(64), iat: 1, signature: 'x',
      session: { ref_sha256: 'd'.repeat(64), content: 'tainted', origins_seen: 2, origins_unwitnessed: 1 } })).not.toBeNull();
  });
});

describe('a signed challenge that requires device binding', () => {
  function envelope(require: ChallengeEnvelope['require'] = { device_binding: true }): { env: ChallengeEnvelope; fetch: (d: string) => Promise<{ kty: string; crv?: string; x?: string; kid: string }[]> } {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
    const env = signChallengeEnvelope({
      audience: 'gate.example', challenge: CHAL, issuedAt: now, expiresAt: now + 600,
      requester: { type: 'domain', id: 'gate.example', kid: 'k1' }, require,
    }, privateKey);
    return { env, fetch: async () => [{ kty: 'OKP', crv: 'Ed25519', x, kid: 'k1' }] };
  }

  it('RED: an unbound presentation is refused before the burn is spent', async () => {
    const { env, fetch } = envelope();
    const r = await present({ statement: 'none', envelope: env, fetchRequesterKeys: fetch });
    expect(!r.ok && r.reason).toBe('device_binding_required');
    expect(consumed()).toBe(false);
  });

  it('required preflight also refuses an unbound request without consuming the burn', async () => {
    const { env, fetch } = envelope();
    const check = await present({ statement: 'none', envelope: env, fetchRequesterKeys: fetch, preflight: true });
    expect(!check.ok && check.reason).toBe('device_binding_required');
    expect(consumed()).toBe(false);
    const r = await present({ statement: 'none', envelope: env, fetchRequesterKeys: fetch });
    expect(!r.ok && r.reason).toBe('device_binding_required');
  });

  it('a bound presentation is issued', async () => {
    seedDevice();
    const { env, fetch } = envelope();
    const r = await present({ envelope: env, fetchRequesterKeys: fetch });
    expect(r.ok).toBe(true);
  });

  it('RED: a burn under the price a signed challenge names is refused and stays unspent; at the price it is issued', async () => {
    const above = envelope({ minimum_burn_atomic: (15n * 10n ** 18n + 1n).toString() });
    const refused = await present({ statement: 'none', envelope: above.env, fetchRequesterKeys: above.fetch });
    expect(!refused.ok && refused.error).toMatch(/insufficient burn/);
    expect(consumed()).toBe(false);
    const at = envelope({ minimum_burn_atomic: FLOOR_15 });
    expect((await present({ statement: 'none', envelope: at.env, fetchRequesterKeys: at.fetch })).ok).toBe(true);
  });

  it('RED: stripping the requirement breaks the requester signature', async () => {
    const { env, fetch } = envelope();
    const { require: _dropped, ...stripped } = env as ChallengeEnvelope & { require?: unknown };
    const r = await present({ statement: 'none', envelope: stripped as ChallengeEnvelope, fetchRequesterKeys: fetch });
    expect(!r.ok && r.reason).toBe('challenge_signature_invalid');
    expect(consumed()).toBe(false);
  });
});

describe('continuity', () => {
  const device = { created_at: 1_000 * DAY };
  it('counts days from the origin and the share of witnessed work', () => {
    expect(computeContinuity({ device, deviceActs: 1, presenterActs: 4, floorMs: null, nowMs: 1_010 * DAY + 5 })).toEqual({
      continuity_days: 10, witnessed_share_bps: 2500, witnessed_acts: 1, bound_via: 'registration',
    });
  });
  it('RED: an unapproved key rotation restarts the clock', () => {
    const floor = continuityFloorMs({ rotation_count: 1, last_rotated_at: 1_008 * DAY }, { epoch: 1, started_ms: 1_008 * DAY, floor_ms: 1_008 * DAY, floor_before_ms: null });
    expect(computeContinuity({ device, deviceActs: 1, presenterActs: 1, floorMs: floor, nowMs: 1_010 * DAY }).continuity_days).toBe(2);
  });
  it('an approved rotation carries continuity', () => {
    const floor = continuityFloorMs({ rotation_count: 1, last_rotated_at: 1_008 * DAY }, { epoch: 1, started_ms: 1_008 * DAY, floor_ms: null, floor_before_ms: null, carried_via: 'existing_device' });
    expect(computeContinuity({ device, deviceActs: 1, presenterActs: 1, floorMs: floor, nowMs: 1_010 * DAY }).continuity_days).toBe(10);
  });
  it('RED: a rotation the epoch record has not caught up with clips at the last rotation (fail-safe)', () => {
    const floor = continuityFloorMs({ rotation_count: 2, last_rotated_at: 1_009 * DAY }, { epoch: 1, started_ms: 1_008 * DAY, floor_ms: null, floor_before_ms: null, carried_via: 'existing_device' });
    expect(floor).toBe(1_009 * DAY);
    expect(continuityFloorMs({ rotation_count: 1 }, null)).toBe(Number.MAX_SAFE_INTEGER);
    expect(computeContinuity({ device, deviceActs: 1, presenterActs: 1, floorMs: Number.MAX_SAFE_INTEGER, nowMs: 1_010 * DAY }).continuity_days).toBe(0);
  });
  it('a device approved by a bound device starts at the approver origin; an unapproved one at its own', () => {
    expect(computeContinuity({ device: { created_at: 1_009 * DAY, continuity_origin_ms: 1_000 * DAY, bound_via: 'existing_device' }, deviceActs: 0, presenterActs: 0, floorMs: null, nowMs: 1_010 * DAY }))
      .toMatchObject({ continuity_days: 10, bound_via: 'existing_device', witnessed_share_bps: 0 });
    expect(computeContinuity({ device: { created_at: 1_009 * DAY, bound_via: 'unapproved' }, deviceActs: 0, presenterActs: 0, floorMs: null, nowMs: 1_010 * DAY }))
      .toMatchObject({ continuity_days: 1, bound_via: 'unapproved' });
  });
});

describe('request-bound presentations', () => {
  it('binds the request key thumbprint into the PoP and the payload', async () => {
    seedDevice();
    const rk = makeRequestKey();
    const r = await present({ requestKey: rk });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.presentation.payload.request_key_thumbprint).toBe(jwkThumbprint(rk));
    const ok = await verifyPresentation(r.presentation, { publicKeys: ed.publicKeys, expectedAudience: 'gate.example', expectedChallenge: CHAL, expectedRequestKeyThumbprint: jwkThumbprint(rk) });
    expect(ok.valid).toBe(true);
    // RED: a request signed by any other key is refused.
    const other = await verifyPresentation(r.presentation, { publicKeys: ed.publicKeys, expectedAudience: 'gate.example', expectedChallenge: CHAL, expectedRequestKeyThumbprint: jwkThumbprint(makeRequestKey()) });
    expect(other).toEqual({ valid: false, reason: 'request_key_mismatch' });
  });

  it('RED: a request key the presenter did not sign into its binding fails the PoP', async () => {
    seedBurn();
    const rk = makeRequestKey();
    const binding = presentationBindingString({ tier: 'reputation', presenter_address: agent.address, aud: 'gate.example', chal: CHAL, iat: now, exp: now + 300, jti: 'j1', burn_id: BURN,
      claims_digest: claimsDigest({ tier: 'reputation', reputation_directive: canonicalReputationDirective({ redact: [], predicates: [] }) }) });
    const r = await producePresentationFromRequest({ db: makeDb(store), env: ed.env, vocabulary: async () => VOCAB } as never,
      { kind: 'agent', walletId: 'aw1', address: agent.address, peOwnerUserId: 'agent1', publicKeyHex: agent.pubkeyHex, standing: {} },
      { tier: 'reputation', burn_id: BURN, audience: 'gate.example', challenge: CHAL, iat: now, exp: now + 300, jti: 'j1',
        pop: { scheme: 'ecdsa_sha256_secp256k1', signature: agent.sign(binding), pubkey: agent.pubkeyHex },
        disclosure: { redact: [], predicates: [] }, request_key: { jwk: rk } });
    expect(!r.ok && r.reason).toBe('bad_presenter_pop');
    expect(consumed()).toBe(false);
  });

  it('RED: a private JWK is refused', async () => {
    seedBurn();
    const r = await producePresentationFromRequest({ db: makeDb(store), env: ed.env } as never,
      { kind: 'agent', walletId: 'aw1', address: agent.address, peOwnerUserId: 'agent1', publicKeyHex: agent.pubkeyHex, standing: {} },
      { tier: 'reputation', burn_id: BURN, audience: 'g', challenge: CHAL, iat: now, exp: now + 300, jti: 'j1', pop: { scheme: 'ecdsa_sha256_secp256k1', signature: '00' },
        request_key: { jwk: { ...makeRequestKey(), d: 'x' } } });
    expect(!r.ok && r.reason).toBe('request_key_malformed');
  });
});

describe('the verifier', () => {
  it('RED: requireDeviceBinding refuses an unbound presentation; passes a bound one', async () => {
    const unbound = await present({ statement: 'none' });
    expect(unbound.ok).toBe(true);
    if (!unbound.ok) return;
    const v = await verifyPresentation(unbound.presentation, { publicKeys: ed.publicKeys, expectedAudience: 'gate.example', expectedChallenge: CHAL, requireDeviceBinding: true });
    expect(v).toEqual({ valid: false, reason: 'device_binding_required' });
    const without = await verifyPresentation(unbound.presentation, { publicKeys: ed.publicKeys, expectedAudience: 'gate.example', expectedChallenge: CHAL });
    expect(without.valid).toBe(true);
  });

  it("RED: a pe_fact payload whose device facts differ from Provian's co-sign is refused", async () => {
    const HASH_A = '0x' + 'ab'.repeat(32);
    const CLAIMS = [{ pe_id: 'pe-1', envelope_hash: HASH_A }];
    const binding = presentationBindingString({ tier: 'pe_fact', presenter_address: agent.address, aud: 'gate.example', chal: CHAL, iat: now, exp: now + 300, jti: 'j1', burn_id: BURN, claims_digest: claimsDigest({ tier: 'pe_fact', pe_facts: CLAIMS }) });
    const key = loadPresentationSigningKey(ed.env);
    if (!key.ok) throw new Error('key');
    const gate = { device: { bound: false as const }, session_content: 'unknown' as const };
    const proof = { pe_id: 'pe-1', envelope_hash: HASH_A, anchored: true as const, anchor: { batch_id: '0x' + '11'.repeat(32) }, leaf: { leaf_value: hashEnvelopeHashLeaf(HASH_A) }, merkle_proof: ['0x' + '22'.repeat(32)], verification: {} };
    const make = (device: Presentation['payload']['device']): Presentation => ({
      tier: 'pe_fact',
      payload: { v: 1, tier: 'pe_fact', iss: agent.address, sub: 'aw1', presenter_address: agent.address, aud: 'gate.example', chal: CHAL, iat: now, exp: now + 300, jti: 'j1', burn_id: BURN,
        presenter_pop: { scheme: 'ecdsa_sha256_secp256k1', signature: agent.sign(binding), pubkey: agent.pubkeyHex }, pe_facts: CLAIMS, device, session_content: 'unknown' },
      provian_jws: signPeFactCosign(buildPeFactCosignPayload({ presenter_address: agent.address, burn_id: BURN, pe_facts: CLAIMS, jti: 'j1', iat: now, exp: now + 300, sub: 'aw1', gate }), key.key),
      proofs: [proof],
    });
    const honest = await verifyPresentation(make({ bound: false }), { publicKeys: ed.publicKeys, expectedAudience: 'gate.example', expectedChallenge: CHAL });
    expect(honest.valid).toBe(true);
    const forged = await verifyPresentation(make({ bound: true, scheme: 'tpm2_quote', non_exportability: 'attested', continuity_days: 900, witnessed_share_bps: 10_000, bound_via: 'registration' }),
      { publicKeys: ed.publicKeys, expectedAudience: 'gate.example', expectedChallenge: CHAL });
    expect(forged).toEqual({ valid: false, reason: 'gate_facts_mismatch' });
  });
});
