import { randomUUID } from 'node:crypto';
import { Firestore } from 'firebase-admin/firestore';
import { MAX_DEVICES_PER_WALLET } from '../../routes/devices';
import { PRIVATE_RETENTION_STATE_COLLECTION, PRIVATE_RETENTION_STATE_DOC } from '../provenance/private-retention';
import { privateFirestore } from '../provenance/private-store';
import { readLinkedDeviceCapture } from './linked-device-selection';

const suite = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') ? describe : describe.skip;

suite('linked device selection', () => {
  const now = 10_000_000;
  const owner = { owner_type: 'agent', owner_wallet_id: 'wallet', status: 'active' };
  let raw: Firestore;
  let db: Firestore;
  const priorKey = process.env.RELAY_SIGNING_KEY;

  beforeEach(async () => {
    process.env.RELAY_SIGNING_KEY = 'local-linked-device-selection-test-key';
    raw = new Firestore({ projectId: 'demo-cost-cut', databaseId: `capture-${randomUUID().slice(0, 8)}` });
    db = privateFirestore(raw);
    await raw.collection(PRIVATE_RETENTION_STATE_COLLECTION).doc(PRIVATE_RETENTION_STATE_DOC)
      .set({ opaque_records_complete: true, opaque_ids_ready: true });
  });

  afterEach(async () => {
    await raw.terminate();
    if (priorKey === undefined) delete process.env.RELAY_SIGNING_KEY;
    else process.env.RELAY_SIGNING_KEY = priorKey;
  });

  it('scopes delivery to the selected active device without borrowing a halted sibling or exposing state', async () => {
    const devices = db.collection('devices');
    const live = devices.doc('live');
    await live.create({ ...owner, capture_health: { updated_at: now, last_work_pe_at_ms: now - 1, process_last_act_at_ms: now - 2 } });
    await devices.doc('other').create({ ...owner, capture_health: { updated_at: now - 5, meter_halted: true } });
    expect(await readLinkedDeviceCapture(db, 'wallet', now)).not.toHaveProperty('meter_halted');
    for (const value of [true, false]) {
      await live.update({ capture_health: { updated_at: now, last_work_pe_at_ms: now - 1, process_last_act_at_ms: now - 2, meter_halted: value } });
      expect(await readLinkedDeviceCapture(db, 'wallet', now)).toMatchObject({
        capture_broken: false, meter_halted: value, last_capture_at_ms: now - 2, last_work_at_ms: now - 1,
      });
    }
  });

  it('selects recent eligible work without reading revoked, human, or unrelated devices', async () => {
    const devices = db.collection('devices');
    const batch = db.batch();
    for (let i = 0; i < MAX_DEVICES_PER_WALLET - 1; i++) {
      batch.create(devices.doc(`idle-${i}`), { ...owner, capture_health: { updated_at: now } });
    }
    for (let i = 0; i < 80; i++) {
      batch.create(devices.doc(`revoked-${i}`), { ...owner, status: 'revoked', last_pe_at: now });
    }
    batch.create(devices.doc('working'), { ...owner, last_pe_at: now - 5_000 });
    batch.create(devices.doc('human'), { ...owner, owner_type: 'human', last_pe_at: now });
    batch.create(devices.doc('unrelated'), { ...owner, owner_wallet_id: 'other-wallet', last_pe_at: now });
    await batch.commit();

    expect(await readLinkedDeviceCapture(db, 'wallet', now)).toMatchObject({ last_capture_at_ms: now - 5_000 });
    await devices.doc('working').update({ status: 'revoked' });
    expect(await readLinkedDeviceCapture(db, 'wallet', now)).toMatchObject({ last_capture_at_ms: null });
    expect(await readLinkedDeviceCapture(db, 'empty-wallet', now)).toBeNull();
  });

  it('refuses an inconsistent wallet beyond the registration limit', async () => {
    const batch = db.batch();
    const devices = db.collection('devices');
    for (let i = 0; i <= MAX_DEVICES_PER_WALLET; i++) {
      batch.create(devices.doc(`active-${i}`), { ...owner, last_pe_at: now + i });
    }
    await batch.commit();
    await expect(readLinkedDeviceCapture(db, 'wallet', now)).rejects.toThrow('exceeds its active device registration limit');
  });
});
