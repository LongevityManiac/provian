import { Firestore } from 'firebase-admin/firestore';
import { randomUUID } from 'crypto';
import { privateFirestore } from '../provenance/private-store';
import { seedFirstRecord } from '../pvt/__test-helpers__/first-record';
import { waitingFirstRecords } from './first-record-claims';
import { runMeterClaimInlet, settleMeterClaims, revertMeterClaimsSettled } from './meter-settlement';
import { METER_PENDING_CLAIMS_COLLECTION } from './meter-store';

const emulator = process.env.FIRESTORE_EMULATOR_HOST ? it : it.skip;
emulator('two private-store sweeps and a daily inlet race for one payout and reorg restores the same member', async () => {
  const raw = new Firestore({ projectId: 'demo-birth', databaseId: 'birth-' + randomUUID().slice(0, 8) });
  try {
    await raw.collection('private_retention_state_v1').doc('d554').set({ opaque_ids_ready: true, opaque_records_complete: true });
    const db = privateFirestore(raw);
    const nowMs = Date.now();
    const { claim } = await seedFirstRecord(db, 61, 'wallet_created', { marked: false, timestamp: nowMs });
    const [a, b] = await Promise.all([waitingFirstRecords(db, nowMs), waitingFirstRecords(db, nowMs)]);
    expect(a.payouts.size).toBe(1);
    expect(a.payouts).toEqual(b.payouts);
    const [payout] = a.payouts.keys();
    await Promise.all([a, b, undefined].map(firstRecords => runMeterClaimInlet(db, { firstRecords, nowMs })));
    expect((await db.collection('pvt9_claim_ledger_v1').get()).docs).toHaveLength(1);
    const member = db.collection(METER_PENDING_CLAIMS_COLLECTION).doc(claim.claim_key);
    expect((await member.get()).get('payout_key')).toBe(payout);
    await settleMeterClaims(db, { claimKeys: [payout], batchId: 'batch', txHash: 'hash', nowMs });
    expect((await waitingFirstRecords(db, nowMs)).payouts.size).toBe(0);
    await revertMeterClaimsSettled(db, { claimKeys: [payout], nowMs });
    expect((await waitingFirstRecords(db, nowMs)).payouts).toEqual(a.payouts);
    // RED: the member must not re-enter aggregation under another kernel id.
    expect((await member.get()).get('state')).toBe('aggregated');
    expect((await runMeterClaimInlet(db, { firstRecords: a, nowMs })).registered).toBe(0);
  } finally { await raw.terminate(); }
}, 60_000);

emulator('a late private seal survives concurrent hold checks and starts its alarm on release', async () => {
  const raw = new Firestore({ projectId: 'demo-birth', databaseId: 'birth-' + randomUUID().slice(0, 8) });
  try {
    await raw.collection('private_retention_state_v1').doc('d554').set({ opaque_ids_ready: true, opaque_records_complete: true });
    const db = privateFirestore(raw);
    const now = Date.now();
    expect((await waitingFirstRecords(db, now)).payouts.size).toBe(0);
    const { claim } = await seedFirstRecord(db, 62, 'agent_wallet_created', { marked: false, timestamp: now });
    const member = db.collection(METER_PENDING_CLAIMS_COLLECTION).doc(claim.claim_key);
    const held = await Promise.all([0, 1].map(() => waitingFirstRecords(db, now, async () => 'pending')));
    expect(held.map(scope => scope.payouts.size)).toEqual([0, 0]);
    expect((await member.get()).data()).toMatchObject({
      first_record_waiting: true, first_record_payable_since_ms: null, state: 'pending',
    });
    const release = now + 7_200_000;
    const [a, b] = await Promise.all([0, 1].map(() => waitingFirstRecords(db, release, async () => null)));
    expect(a.payouts.size).toBe(1);
    expect(a.payouts).toEqual(b.payouts);
    expect(a.oldestMs).toBe(release);
    // A later sweep cannot keep resetting the timer on an already released member.
    expect((await waitingFirstRecords(db, release + 600_000, async () => null)).oldestMs).toBe(release);
  } finally { await raw.terminate(); }
}, 60_000);
