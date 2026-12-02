/**
 * The large-body gate checks a device credential before the body is read. A DeviceKey is
 * verified in full; a DeviceSignature is verified in everything except the body hash and the
 * single-use nonce, which wait for the body. The precheck writes nothing.
 */
import type { Firestore } from 'firebase-admin/firestore';
import crypto, { webcrypto } from 'crypto';

type CryptoKey = webcrypto.CryptoKey;
type CryptoKeyPair = webcrypto.CryptoKeyPair;
import { precheckDeviceCredential } from './device-auth';

const KEY = 'pdk_' + 'a'.repeat(32);
const SECRET = 'pds_' + 'b'.repeat(64);

const PATH = '/v1/archive/device/parts';
let signingKeys: CryptoKeyPair;
let otherKeys: CryptoKeyPair;
let publicKeyHex = '';

beforeAll(async () => {
  const subtle = crypto.webcrypto.subtle;
  signingKeys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  otherKeys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  publicKeyHex = Buffer.from(await subtle.exportKey('raw', signingKeys.publicKey)).toString('hex');
});

/** A bound X-Provian-Signature header the way the SDK builds it. */
async function signedHeader(overrides: Record<string, unknown> = {}, key: CryptoKey = signingKeys.privateKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const preimage = Buffer.from(JSON.stringify({
    mth: 'POST', pth: PATH, bh: 'a'.repeat(64), iat: now, exp: now + 300,
    jti: crypto.randomBytes(16).toString('hex'), aud: 'provian-relay-prod', ...overrides,
  })).toString('base64url');
  const sig = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(preimage));
  return `${preimage}.${Buffer.from(sig).toString('base64url')}`;
}

async function fixture(status: 'active' | 'revoked' = 'active') {
  const salt = crypto.randomBytes(32).toString('hex'); // hashed the way device registration stores it; checked by the real verifier
  const creds = { api_key_salt: salt, api_key_hash: crypto.scryptSync(`${KEY}:${SECRET}`, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex') };
  const device = {
    device_id: 'dev_1', owner_type: 'human', owner_user_id: 'u1', owner_wallet_id: 'w1', status,
    device_key_hash: creds.api_key_hash, device_key_salt: creds.api_key_salt, device_key_prefix: KEY.slice(0, 20),
    signing_method: 'secure_enclave_p256', signing_public_key: publicKeyHex,
  };
  const writes: string[] = [];
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => ({
        async get() {
          if (name === 'device_key_index' && id === KEY.slice(0, 20)) return { exists: true, data: () => ({ device_id: 'dev_1' }) };
          if (name === 'devices' && id === 'dev_1') return { exists: true, data: () => device };
          return { exists: false, data: () => undefined };
        },
        async set() { writes.push(`${name}/${id}`); },
        async update() { writes.push(`${name}/${id}`); },
      }),
    }),
  } as unknown as Firestore;
  return { db, writes };
}

describe('precheckDeviceCredential', () => {
  it('verifies a DeviceKey credential in full', async () => {
    const { db, writes } = await fixture();
    expect(await precheckDeviceCredential(db, `DeviceKey ${KEY}:${SECRET}`)).toEqual({ ok: true, deviceId: 'dev_1', verified: true });
    expect(await precheckDeviceCredential(db, `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString('base64')}`)).toMatchObject({ ok: true, verified: true });
    expect(writes).toEqual([]);
  });

  it('refuses a wrong secret, an unknown key, a malformed header and a revoked device', async () => {
    const { db } = await fixture();
    expect(await precheckDeviceCredential(db, `DeviceKey ${KEY}:pds_${'c'.repeat(64)}`)).toMatchObject({ ok: false, status: 401 });
    expect(await precheckDeviceCredential(db, `DeviceKey pdk_${'f'.repeat(32)}:${SECRET}`)).toMatchObject({ ok: false, status: 401 });
    expect(await precheckDeviceCredential(db, 'DeviceKey nocolon')).toMatchObject({ ok: false, status: 401 });
    expect(await precheckDeviceCredential(db, undefined)).toMatchObject({ ok: false, status: 401 });
    const revoked = await fixture('revoked');
    expect(await precheckDeviceCredential(revoked.db, `DeviceKey ${KEY}:${SECRET}`)).toMatchObject({ ok: false, status: 403 });
  });

  it('verifies a DeviceSignature header before the body: only the device key holder passes', async () => {
    const { db, writes } = await fixture();
    const request = async (overrides: Record<string, unknown> = {}, key?: CryptoKey) =>
      ({ method: 'POST', path: PATH, signatureHeader: await signedHeader(overrides, key) });
    expect(await precheckDeviceCredential(db, 'DeviceSignature dev_1', await request())).toEqual({ ok: true, deviceId: 'dev_1', verified: true });
    expect(writes).toEqual([]); // the nonce is not consumed here; the route's full check consumes it
  });

  it('RED: a DeviceSignature without a valid header for this request is refused before the body', async () => {
    const { db } = await fixture();
    const now = Math.floor(Date.now() / 1000);
    const refused = async (request: { method: string; path: string; signatureHeader: string | undefined } | undefined) =>
      expect(await precheckDeviceCredential(db, 'DeviceSignature dev_1', request)).toMatchObject({ ok: false, status: 401 });
    await refused(undefined); // no request context at all
    await refused({ method: 'POST', path: PATH, signatureHeader: undefined }); // the id alone, which used to pass
    await refused({ method: 'POST', path: PATH, signatureHeader: await signedHeader({}, otherKeys.privateKey) });
    await refused({ method: 'POST', path: '/v1/meter/batch', signatureHeader: await signedHeader() });
    await refused({ method: 'PUT', path: PATH, signatureHeader: await signedHeader() });
    await refused({ method: 'POST', path: PATH, signatureHeader: await signedHeader({ exp: now - 1 }) });
    await refused({ method: 'POST', path: PATH, signatureHeader: await signedHeader({ iat: now + 3600 }) });
    await refused({ method: 'POST', path: PATH, signatureHeader: await signedHeader({ aud: 'another-relay' }) });
    await refused({ method: 'POST', path: PATH, signatureHeader: await signedHeader({ jti: 'short' }) });
    const valid = await signedHeader();
    await refused({ method: 'POST', path: PATH, signatureHeader: valid.slice(0, valid.indexOf('.')) + '.AAAA' });
  });

  it('resolves the DeviceSignature id to a registered, unrevoked device first', async () => {
    const { db } = await fixture();
    const request = { method: 'POST', path: PATH, signatureHeader: await signedHeader() };
    expect(await precheckDeviceCredential(db, 'DeviceSignature dev_unknown', request)).toMatchObject({ ok: false, status: 401 });
    expect(await precheckDeviceCredential(db, 'DeviceSignature a/b', request)).toMatchObject({ ok: false, status: 401 });
    const revoked = await fixture('revoked');
    expect(await precheckDeviceCredential(revoked.db, 'DeviceSignature dev_1', request)).toMatchObject({ ok: false, status: 403 });
  });
});
