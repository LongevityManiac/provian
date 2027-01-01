import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { emptyAggregateDocument, type EconomicAggregateDocument } from '../pvt/policy/economic-aggregate';
import { noteBatchClaimSettlement, repairBatchPending, pendingBatchTotals } from './batch-economics';

describe('compact batch economics lifecycle', () => {
  it('moves pending economics once after every payee leg, retains unacked transit, and restores pending after reorg', async () => {
    const fake = createFakeFirestore(), db = fake as unknown as Firestore;
    const batch = fake.collection('meter_batches_v1').doc('batch');
    const agg = emptyAggregateDocument('actor');
    agg.roles.contributor.pes_by_mint_status.eligible = 2;
    agg.roles.contributor.batch_pending_rated_atomic = '100';
    agg.roles.contributor.batch_pending_rated_by_category_atomic = { compute: '100' };
    agg.roles.contributor.batch_pending_fixed_by_category_atomic = { compute: '0' };
    await fake.collection('pe_economic_aggregates').doc('actor').set(agg as unknown as Record<string, unknown>);
    await batch.set({ per_batch_pricing: true, anchored: true, economic_settled: false, settlement_complete: false,
      economic_claim_keys: ['agent', 'human'], economic_paid_claim_keys: [],
      economic_totals: [{ identity: 'actor', role: 'contributor', category: 'compute', count: 2, rated: '100', fixed: '0' }], expire_at: null });
    const mailbox = fake.collection('pe_mailbox_v1').doc('waiting');
    await mailbox.set({ batch_hash: 'batch', items: [{ box: 'ciphertext' }] });
    const claim = (claim_key: string) => ({ unit: 'batch' as const, batch_hash: 'batch', claim_key });
    expect(await noteBatchClaimSettlement(db, claim('agent'), true, 1000)).toBe(0);
    expect((await batch.get()).data()?.economic_settled).toBe(false);
    expect(await noteBatchClaimSettlement(db, claim('human'), true, 2000)).toBe(2);
    expect((await batch.get()).data()?.expire_at).toBeNull();
    expect(await noteBatchClaimSettlement(db, claim('human'), true, 3000)).toBe(0);
    let role = ((await fake.collection('pe_economic_aggregates').doc('actor').get()).data() as unknown as EconomicAggregateDocument).roles.contributor;
    expect(role.pes_by_mint_status.eligible ?? 0).toBe(0);
    expect(role.pes_by_mint_status.minted).toBe(2);
    expect(role.batch_pending_rated_atomic).toBe('0');
    await mailbox.delete();
    await noteBatchClaimSettlement(db, claim('human'), false, 4000);
    role = ((await fake.collection('pe_economic_aggregates').doc('actor').get()).data() as unknown as EconomicAggregateDocument).roles.contributor;
    expect(role.pes_by_mint_status.eligible).toBe(2);
    expect(role.pes_by_mint_status.minted ?? 0).toBe(0);
    expect(role.batch_pending_rated_atomic).toBe('100');
    expect((await batch.get()).data()?.expire_at).toBeNull();
    expect(await noteBatchClaimSettlement(db, claim('human'), true, 5000)).toBe(2);
    expect((await batch.get()).data()?.expire_at).not.toBeNull();
  });
});

describe.each(['beneficiary', 'agent'])('%s paid first', first => {
  async function setup(legacy = false) {
    const fake = createFakeFirestore(), db = fake as unknown as Firestore;
    const totals = (['contributor', 'beneficiary'] as const).map((role, i) => ({
      identity: role, role, category: 'compute', count: 2, rated: i ? '80' : '20', fixed: '0',
    }));
    for (const total of totals) {
      const doc = emptyAggregateDocument(total.identity), role = doc.roles[total.role];
      role.pes_by_mint_status.eligible = 2;
      role.batch_pending_rated_atomic = total.rated;
      role.batch_pending_rated_by_category_atomic = { compute: total.rated };
      if (total.role === 'beneficiary') role.beneficiary_input_rated_by_actor_atomic = { actor: '80' };
      await db.collection('pe_economic_aggregates').doc(total.identity).set(doc);
    }
    const keys = ['agent', 'beneficiary', first + '2'];
    const batch = db.collection('meter_batches_v1').doc('batch');
    await batch.set({ actor_id: 'actor', per_batch_pricing: true, anchored: true, economic_settled: false,
      economic_claim_keys: keys, economic_paid_claim_keys: legacy ? [first, first + '2'] : [], economic_totals: totals });
    for (const key of keys) await db.collection('meter_pending_claims_v1').doc(key).set({
      unit: 'batch', batch_hash: 'batch', claim_key: key, leg: key.replace('2', ''),
      state: legacy && key.startsWith(first) ? 'settled' : 'registered',
    });
    const move = (claim_key: string, paid: boolean) => noteBatchClaimSettlement(db, {
      unit: 'batch', batch_hash: 'batch', claim_key,
    }, paid, 100, tx => tx.update(db.collection('meter_pending_claims_v1').doc(claim_key), { state: paid ? 'settled' : 'registered' }));
    const amounts = async () => Promise.all(totals.map(async t => {
      const role = (await db.collection('pe_economic_aggregates').doc(t.identity).get()).data()!.roles[t.role];
      if (t.role === 'beneficiary') expect(role.beneficiary_input_rated_by_actor_atomic.actor ?? '0').toBe(role.batch_pending_rated_atomic);
      return role.batch_pending_rated_atomic;
    }));
    return { move, amounts, batch, db };
  }
  const other = first === 'agent' ? 'beneficiary' : 'agent';
  const half = first === 'agent' ? ['0', '80'] : ['20', '0'];
  it.each([true, false])('last of two, replay and reversal (first reversed first: %s)', async sameOrder => {
    const { move, amounts, batch } = await setup();
    await move(first, true);
    expect(await amounts()).toEqual(['20', '80']);
    await move(first + '2', true);
    await move(first + '2', true);
    expect(await amounts()).toEqual(half);
    expect((await batch.get()).data()).toMatchObject({ economic_settled: false, settlement_complete: false });
    await move(other, true);
    expect(await amounts()).toEqual(['0', '0']);
    expect((await batch.get()).data()).toMatchObject({ economic_settled: true, settlement_complete: true });
    await move(sameOrder ? first : other, false);
    expect(await amounts()).toEqual(sameOrder ? (first === 'agent' ? ['20', '0'] : ['0', '80']) : half);
    await move(sameOrder ? other : first, false);
    expect(await amounts()).toEqual(['20', '80']);
  });
  it('repairs legacy sums once, including after a paid sibling expires', async () => {
    const { db, amounts, batch } = await setup(true);
    await db.collection('meter_pending_claims_v1').doc(first).delete();
    expect(await repairBatchPending(db, 'batch')).toBe(true);
    expect(await amounts()).toEqual(['20', '80']);
    expect(await repairBatchPending(db, 'batch', true)).toBe(true);
    expect(await repairBatchPending(db, 'batch', true)).toBe(false);
    expect(await amounts()).toEqual(half);
    expect(pendingBatchTotals((await batch.get()).data()!).map(t => t.rated)).toEqual(half.filter(n => n !== '0'));
  });
  it('catches up a half-paid legacy batch on replay', async () => {
    const { move, amounts } = await setup(true);
    await move(first, true);
    expect(await amounts()).toEqual(half);
  });
});
