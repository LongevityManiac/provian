/**
 * The payout sweep and a request's settlement record, against the in-memory Firestore double:
 * the sweep takes the OLDEST open requests whatever the backlog's size, resumes after the last one
 * it examined so requests that keep waiting never starve newer ones, and a request whose settlement
 * run stopped early stays open, keeping what that run settled until it closes. A paid request is
 * never closed without paying out.
 */
import { describe, it, expect } from '@jest/globals';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { METER_PENDING_CLAIMS_COLLECTION } from '../meter/meter-store';
import {
  advancePayout,
  PAYOUT_REQUESTS_COLLECTION,
  storePaidPayoutRequest,
  sweepPayouts,
  type PayoutDeps,
  type PayoutSettleOutcome,
} from './on-demand-payout';
import type { PayoutChain } from './payout-chain';

const NOW = 1_800_000_000_000;

function makeDeps(db: Firestore, settle: (payee: string) => PayoutSettleOutcome): { deps: PayoutDeps; settled: string[] } {
  const settled: string[] = [];
  const deps: PayoutDeps = {
    db,
    chain: { gasPriceWei: async () => 0n, l1FeeUpperBoundWei: async () => 0n } as unknown as PayoutChain,
    ethUsd: async () => 4000,
    payeeHold: async () => null,
    settle: async (payee) => { settled.push(payee); return settle(payee); },
    withGasKeyLease: async (fn) => fn(),
    now: () => NOW,
    sleep: async () => {},
    log: () => {},
  };
  return { deps, settled };
}

function payeeOf(n: number): string {
  return `0x${n.toString(16).padStart(40, '0')}`;
}

/** One ready payout claim for `payee`: work a settlement run would settle now. */
async function seedReadyWork(db: Firestore, payee: string): Promise<void> {
  await db.collection(METER_PENDING_CLAIMS_COLLECTION).doc(`claim_${payee}`).set({
    contributor: payee, state: 'pending', claim_key: `k_${payee}`, unit: 'payout',
    record_points_atomic: '1000000000000000000', beneficiary_class: 'human', ready_at_ms: NOW - 1,
  });
}

async function seedCharged(db: Firestore, key: string, payee: string, createdAtMs: number, opts: { work?: boolean } = {}): Promise<string> {
  const request = storePaidPayoutRequest({
    payee, requestedBy: 'u_fixture', platform: 'app_store', storeTransactionKey: key, readyPointsAtomic: 1n, nowMs: createdAtMs,
  });
  await db.collection(PAYOUT_REQUESTS_COLLECTION).doc(request.request_id).set(request as unknown as Record<string, unknown>);
  if (opts.work !== false) await seedReadyWork(db, payee);
  return request.request_id;
}

const SETTLED_ONE: PayoutSettleOutcome = { kind: 'settled', cycleId: 'c', claimsSettled: 1, batchesConfirmed: 1, feeWeiSpent: '1' };

describe('sweepPayouts order', () => {
  it('RED: with a backlog far larger than the limit, the oldest requests are the ones examined', async () => {
    const db = createFakeFirestore() as unknown as Firestore;
    const LIMIT = 3;
    const BACKLOG = LIMIT * 5 + 9;
    // Newer requests are written first; the three oldest are written last, so no unordered read
    // bounded by a multiple of the limit reaches them.
    for (let i = 0; i < BACKLOG; i += 1) await seedCharged(db, `newer_${i}`, payeeOf(1000 + i), NOW - 1_000 + i);
    const oldest = [payeeOf(1), payeeOf(2), payeeOf(3)];
    await seedCharged(db, 'oldest_c', oldest[2], NOW - 70_000);
    await seedCharged(db, 'oldest_a', oldest[0], NOW - 90_000);
    await seedCharged(db, 'oldest_b', oldest[1], NOW - 80_000);

    const { deps, settled } = makeDeps(db, () => SETTLED_ONE);
    const sweep = await sweepPayouts(deps, LIMIT);
    expect(sweep).toEqual({ examined: LIMIT, settled: LIMIT, waiting: 0 });
    expect(settled).toEqual(oldest);
  });

  it('RED: requests that keep waiting never starve newer ones — the sweep resumes after the last it examined', async () => {
    const db = createFakeFirestore() as unknown as Firestore;
    const LIMIT = 3;
    // More permanently waiting requests than one sweep examines, all older than the one that can settle.
    const stuck = Array.from({ length: LIMIT * 2 + 1 }, (_, i) => payeeOf(100 + i));
    for (let i = 0; i < stuck.length; i += 1) await seedCharged(db, `stuck_${i}`, stuck[i], NOW - 100_000 + i);
    const newer = payeeOf(999);
    const newerId = await seedCharged(db, 'newer', newer, NOW - 1_000);
    const { deps, settled } = makeDeps(db, (payee) => (payee === newer ? SETTLED_ONE : { kind: 'wait', reason: 'recourse_membership_transition_pending' }));
    const runs = Math.ceil((stuck.length + 1) / LIMIT);
    for (let i = 0; i < runs; i += 1) await sweepPayouts(deps, LIMIT);
    expect(settled).toContain(newer);
    expect((await advancePayout(deps, newerId)).state).toBe('settled');
    // Every stuck request was examined too, oldest first in the first pass.
    expect(settled.slice(0, LIMIT)).toEqual(stuck.slice(0, LIMIT));
    for (const p of stuck) expect(settled).toContain(p);
  });

  it('the sweep wraps to the oldest after the newest, and never examines a request twice in one run', async () => {
    const db = createFakeFirestore() as unknown as Firestore;
    const payees = [payeeOf(41), payeeOf(42), payeeOf(43), payeeOf(44)];
    for (let i = 0; i < payees.length; i += 1) await seedCharged(db, `wrap_${i}`, payees[i], NOW - 10_000 + i);
    const { deps, settled } = makeDeps(db, () => ({ kind: 'wait', reason: 'gas_above_fee' }));
    await sweepPayouts(deps, 3);
    await sweepPayouts(deps, 3);
    expect(settled).toEqual([payees[0], payees[1], payees[2], payees[3], payees[0], payees[1]]);
    settled.length = 0;
    await sweepPayouts(deps, 10);
    expect(settled).toEqual([payees[2], payees[3], payees[0], payees[1]]);
  });

  it('control: the population is non-empty and a request outside the open states is never examined', async () => {
    const db = createFakeFirestore() as unknown as Firestore;
    const id = await seedCharged(db, 'closed', payeeOf(7), NOW - 5_000);
    await db.collection(PAYOUT_REQUESTS_COLLECTION).doc(id).set({ state: 'settled' }, { merge: true });
    await seedCharged(db, 'open', payeeOf(8), NOW - 1_000);
    const { deps, settled } = makeDeps(db, () => SETTLED_ONE);
    expect(await sweepPayouts(deps, 5)).toEqual({ examined: 1, settled: 1, waiting: 0 });
    expect(settled).toEqual([payeeOf(8)]);
  });
});

describe('a settlement run that stopped early', () => {
  it('RED: leaves the request open with what it settled, and the finished run closes it with the cycle total', async () => {
    const db = createFakeFirestore() as unknown as Firestore;
    const id = await seedCharged(db, 'partial_same_cycle', payeeOf(21), NOW - 1_000);
    const runs: PayoutSettleOutcome[] = [
      { kind: 'wait', reason: 'transaction_limit', progress: { cycleId: 'cycle-a', claimsSettled: 2, batchesConfirmed: 1, feeWeiSpent: '5' } },
      // The cycle's totals are running totals: the finished run reports all three claims.
      { kind: 'settled', cycleId: 'cycle-a', claimsSettled: 3, batchesConfirmed: 2, feeWeiSpent: '9' },
    ];
    const { deps } = makeDeps(db, () => runs.shift()!);
    expect(await advancePayout(deps, id)).toMatchObject({
      state: 'charged', waiting_reason: 'transaction_limit', settled_at_ms: null, settlement: null,
      settlement_progress: { 'cycle-a': { claims_settled: 2, batches_confirmed: 1, fee_wei_spent: '5' } },
    });
    expect(await advancePayout(deps, id)).toMatchObject({
      state: 'settled',
      settlement: { cycle_id: 'cycle-a', claims_settled: 3, batches_confirmed: 2, fee_wei_spent: '9' },
    });
  });

  it('RED: what an earlier cycle settled is kept when a later cycle finishes with nothing left', async () => {
    const db = createFakeFirestore() as unknown as Firestore;
    const id = await seedCharged(db, 'partial_two_cycles', payeeOf(22), NOW - 1_000);
    const runs: PayoutSettleOutcome[] = [
      { kind: 'wait', reason: 'run_time_limit', progress: { cycleId: 'cycle-a', claimsSettled: 2, batchesConfirmed: 1, feeWeiSpent: '5' } },
      { kind: 'wait', reason: 'run_time_limit', progress: { cycleId: 'cycle-b', claimsSettled: 1, batchesConfirmed: 1, feeWeiSpent: '4' } },
      { kind: 'nothing', cycleId: 'cycle-c' },
    ];
    const { deps } = makeDeps(db, () => runs.shift()!);
    expect((await advancePayout(deps, id)).state).toBe('charged');
    expect((await advancePayout(deps, id)).state).toBe('charged');
    expect(await advancePayout(deps, id)).toMatchObject({
      state: 'settled',
      settlement: { cycle_id: 'cycle-c', claims_settled: 3, batches_confirmed: 2, fee_wei_spent: '9' },
    });
  });
});

describe('a paid request is never closed without paying out', () => {
  it('RED: a run that settles nothing leaves the request open, and the next ready earnings settle under it', async () => {
    const db = createFakeFirestore() as unknown as Firestore;
    const id = await seedCharged(db, 'nothing_then_work', payeeOf(31), NOW - 1_000);
    const runs: PayoutSettleOutcome[] = [{ kind: 'nothing', cycleId: 'cycle-a' }, SETTLED_ONE];
    const { deps } = makeDeps(db, () => runs.shift()!);
    expect(await advancePayout(deps, id)).toMatchObject({ state: 'charged', waiting_reason: 'nothing_settled', settled_at_ms: null, settlement: null });
    expect(await advancePayout(deps, id)).toMatchObject({ state: 'settled', settlement: { claims_settled: 1 } });
  });

  it('RED: with nothing ready (the daily run settled it first) no settlement runs and the request stays open', async () => {
    const db = createFakeFirestore() as unknown as Firestore;
    const id = await seedCharged(db, 'no_work', payeeOf(32), NOW - 1_000, { work: false });
    const { deps, settled } = makeDeps(db, () => SETTLED_ONE);
    expect(await advancePayout(deps, id)).toMatchObject({ state: 'charged', waiting_reason: 'nothing_ready' });
    expect(settled).toEqual([]);
    // Earnings become ready: the open request settles them.
    await seedReadyWork(db, payeeOf(32));
    expect(await advancePayout(deps, id)).toMatchObject({ state: 'settled' });
    expect(settled).toEqual([payeeOf(32)]);
  });
});

describe('a payee settlement would withhold is never charged', () => {
  it('RED: a paid request for a held payee answers payee_held before the chain is touched; nothing is recorded', async () => {
    const { Wallet } = await import('ethers');
    const { signedPaymentHeader } = await import('./payout-test-fixtures');
    const { requestPayout } = await import('./on-demand-payout');
    const db = createFakeFirestore() as unknown as Firestore;
    const payer = Wallet.createRandom();
    const payee = payer.address.toLowerCase();
    await seedReadyWork(db, payee);
    const touched: string[] = [];
    const chain = new Proxy({}, { get: (_t, name) => async () => { touched.push(String(name)); return 0n; } }) as unknown as PayoutChain;
    const { deps } = makeDeps(db, () => SETTLED_ONE);
    const held: PayoutDeps = { ...deps, chain, payeeHold: async () => 'recourse_membership_transition_pending' };
    const header = await signedPaymentHeader(payer, Math.floor(NOW / 1000));
    expect(await requestPayout(held, { payee, payeeKind: 'agent', requestedBy: 'aw_1', paymentHeader: header }))
      .toEqual({ kind: 'payee_held', reason: 'recourse_membership_transition_pending' });
    expect(touched).toEqual([]);
    expect(await requestPayout(held, { payee, payeeKind: 'agent', requestedBy: 'aw_1', paymentHeader: undefined }))
      .toEqual({ kind: 'payee_held', reason: 'recourse_membership_transition_pending' });
    expect((await db.collection(PAYOUT_REQUESTS_COLLECTION).get()).size).toBe(0);
    // Control: the same request for a payee that is not held reaches the chain checks.
    await requestPayout({ ...held, payeeHold: async () => null }, { payee, payeeKind: 'agent', requestedBy: 'aw_1', paymentHeader: header }).catch(() => undefined);
    expect(touched.length).toBeGreaterThan(0);
  });
});
