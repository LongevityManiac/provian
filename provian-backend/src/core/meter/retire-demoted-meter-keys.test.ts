import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { prepareDemotedMeterRetention } from './retire-demoted-meter-keys';
import type { MeterPendingClaim } from './meter-store';

it('retires new terminal keys and completed batches; unpaid siblings and old TTLs remain intact', async () => {
  const fake = createFakeFirestore(), db = fake as unknown as Firestore, now = Date.UTC(2026, 9, 30);
  for (const id of ['done', 'pending', 'legacy']) {
    fake.store.set('meter_act_keys_v1/' + id, { batch_hash: id, created_at_ms: now - 1000,
      ...(id === 'legacy' ? { expire_at: 123 } : { pending_retention_v1: true, expire_at: null }) });
    fake.store.set('meter_batches_v1/' + id, { per_batch_pricing: true, anchored: true, settlement_complete: false, expire_at: null });
    fake.store.set('meter_pending_claims_v1/' + id, { batch_hash: id, state: 'pending' });
  }
  fake.store.set('meter_pending_claims_v1/sibling', { batch_hash: 'pending', state: 'pending' });
  const overrides = new Map(['done','pending','legacy'].map(id => [id, { state: 'void' } as MeterPendingClaim]));
  await db.runTransaction(async tx => {
    const snaps = await Promise.all(['done','pending','legacy'].map(id => tx.get(db.collection('meter_act_keys_v1').doc(id))));
    const apply = await prepareDemotedMeterRetention(db, tx, snaps, overrides, now); apply();
  });
  expect(fake.store.get('meter_act_keys_v1/done')!.expire_at).not.toBeNull();
  expect(fake.store.get('meter_batches_v1/done')!.settlement_complete).toBe(true);
  expect(fake.store.get('meter_batches_v1/done')!.expire_at).not.toBeNull();
  expect(fake.store.get('meter_batches_v1/pending')!.settlement_complete).toBe(false);
  expect(fake.store.get('meter_batches_v1/pending')!.expire_at).toBeNull();
  expect(fake.store.get('meter_act_keys_v1/legacy')!.expire_at).toBe(123);
  expect(fake.store.get('meter_batches_v1/legacy')!.expire_at).toBeNull();
});

it.each([true, false])('keeps a held sibling across takeover retries (new metadata %s)', async indexed => {
  const fake = createFakeFirestore(), db = fake as unknown as Firestore, now = Date.UTC(2026, 11, 30);
  fake.store.set('meter_act_keys_v1/old', { batch_hash: 'mixed', created_at_ms: now, pending_retention_v1: true });
  fake.store.set('meter_batches_v1/mixed', { per_batch_pricing: true, anchored: true,
    retained_act_ids: ['old', 'held'], ...(indexed ? { initial_held_act_ids: ['old', 'held'] } : {}),
    settlement_complete: false, expire_at: null });
  fake.store.set('meter_held_acts_v1/held', { held_reason: 'deferred' });
  fake.store.set('meter_held_acts_v1/old', { held_reason: 'payee_missing' });
  fake.store.set('meter_pending_claims_v1/c', { batch_hash: 'mixed', state: 'pending' });
  const run = () => db.runTransaction(async tx => {
    const key = await tx.get(db.collection('meter_act_keys_v1').doc('old'));
    const apply = await prepareDemotedMeterRetention(db, tx, [key], new Map([['c', { state: 'void' } as MeterPendingClaim]]), now);
    tx.delete(db.collection('meter_held_acts_v1').doc('old'));
    apply();
  });
  await run(); await run();
  expect(fake.store.get('meter_batches_v1/mixed')).toMatchObject({ settlement_complete: false, expire_at: null });
  fake.store.delete('meter_held_acts_v1/held');
  await run();
  expect(fake.store.get('meter_batches_v1/mixed')!.settlement_complete).toBe(true);
  expect(fake.store.get('meter_batches_v1/mixed')!.expire_at).toBeTruthy();
});
