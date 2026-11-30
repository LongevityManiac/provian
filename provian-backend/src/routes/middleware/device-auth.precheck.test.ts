/**
 * The large-body gate checks a device credential before the body is read. A DeviceKey is
 * verified in full; a DeviceSignature (which signs the body) only resolves to a registered,
 * unrevoked device and is reported as unverified. The precheck writes nothing.
 */
import type { Firestore } from 'firebase-admin/firestore';
import crypto from 'crypto';
import { precheckDeviceCredential } from './device-auth';

const KEY = 'pdk_' + 'a'.repeat(32);
const SECRET = 'pds_' + 'b'.repeat(64);

async function fixture(status: 'active' | 'revoked' = 'active') {
  const salt = crypto.randomBytes(32).toString('hex'); // hashed the way device registration stores it; checked by the real verifier
  const creds = { api_key_salt: salt, api_key_hash: crypto.scryptSync(`${KEY}:${SECRET}`, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex') };
  const device = {
    device_id: 'dev_1', owner_type: 'human', owner_user_id: 'u1', owner_wallet_id: 'w1', status,
    device_key_hash: creds.api_key_hash, device_key_salt: creds.api_key_salt, device_key_prefix: KEY.slice(0, 20),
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

  it('resolves a DeviceSignature id to a registered device, unverified until the body is checked', async () => {
    const { db } = await fixture();
    expect(await precheckDeviceCredential(db, 'DeviceSignature dev_1')).toEqual({ ok: true, deviceId: 'dev_1', verified: false });
    expect(await precheckDeviceCredential(db, 'DeviceSignature dev_unknown')).toMatchObject({ ok: false, status: 401 });
    expect(await precheckDeviceCredential(db, 'DeviceSignature a/b')).toMatchObject({ ok: false, status: 401 });
    const revoked = await fixture('revoked');
    expect(await precheckDeviceCredential(revoked.db, 'DeviceSignature dev_1')).toMatchObject({ ok: false, status: 403 });
  });
});
