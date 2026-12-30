import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { privateRetentionCollection } from '../provenance/private-retention';
import { batchRetention } from './batch-retention';
import { settleMeterClaims, revertMeterClaimsSettled } from './meter-settlement';
import { noteBatchClaimSettlement } from './batch-economics';
import { METER_HELD_ACTS_COLLECTION } from './meter-store';

const suite = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
suite('batch retention under concurrent release', () => {
  const app = initializeApp({ projectId: 'demo-retention-' + Date.now() }, 'batch-retention');
  const db = getFirestore(app);
  beforeAll(() => { process.env.RELAY_SIGNING_KEY = 'batch-retention-test-only'; });
  afterAll(async () => { await deleteApp(app); });

  it('a failed direct claim transition never commits a half-closed or half-open batch', async () => {
    const hash = 'direct', now = Date.now();
    const batch = db.collection('meter_batches_v1').doc(hash);
    const claim = db.collection('meter_pending_claims_v1').doc('direct');
    await batch.create({ anchored: true, per_batch_pricing: true, economic_claim_keys: [],
      economic_settled: true, economic_totals: [], settlement_complete: false, expire_at: null });
    await claim.create({ unit: 'act', claim_key: 'direct', batch_hash: hash, state: 'registered', acts: [] });
    // Reject any direct write outside the transaction, so the old split write fails.
    const proto = Object.getPrototypeOf(claim);
    const direct = jest.spyOn(proto, 'update').mockRejectedValue(new Error('non-atomic claim write'));
    try {
      const args = { claimKeys: ['direct'], nowMs: now, batchId: 'batch', txHash: 'test' };
      await settleMeterClaims(db, args);
      expect((await claim.get()).get('state')).toBe('settled');
      expect((await batch.get()).get('expire_at')).toBeTruthy();
      await revertMeterClaimsSettled(db, args);
      expect((await claim.get()).get('state')).toBe('registered');
      expect((await batch.get()).data()).toMatchObject({ settlement_complete: false, expire_at: null });
      expect(direct).not.toHaveBeenCalled();
    } finally { direct.mockRestore(); }
  });

  it('serializes settlement and release, including two concurrent terminal releases', async () => {
    const hash = 'mixed', now = Date.now();
    const ref = db.collection('meter_batches_v1').doc(hash);
    const holds = privateRetentionCollection(db, METER_HELD_ACTS_COLLECTION);
    const ids = ['first', 'second', 'last'];
    await ref.create({ anchored: true, per_batch_pricing: true, economic_claim_keys: [],
      economic_settled: true, economic_totals: [], initial_held_act_ids: ids, settlement_complete: false, expire_at: null });
    for (const id of ids) await holds.doc(id).create({ held_reason: 'deferred', key: { batch_hash: hash } });
    const claim = { unit: 'act' as const, claim_key: 'paid', batch_hash: hash };
    await db.collection('meter_pending_claims_v1').doc('paid').create({ ...claim, state: 'settled' });
    const settle = () => noteBatchClaimSettlement(db, claim, true, now);
    const release = (id: string) => db.runTransaction(async tx => {
      const batch = (await tx.get(ref)).data()!;
      const result = await batchRetention(db, tx, hash, batch, true, now, new Set([id]));
      tx.delete(holds.doc(id));
      tx.update(ref, result);
    });
    await Promise.all([settle(), release('first')]);
    expect((await ref.get()).data()).toMatchObject({ settlement_complete: false, expire_at: null });
    await Promise.all([release('second'), release('last'), settle()]);
    expect((await holds.get()).size).toBe(0);
    const closed = (await ref.get()).data()!;
    expect(closed.settlement_complete).toBe(true);
    expect(closed.expire_at.toMillis()).toBeGreaterThan(now);
    await noteBatchClaimSettlement(db, claim, false, now);
    expect((await ref.get()).data()).toMatchObject({ settlement_complete: false, expire_at: null });
  }, 45000);
});
