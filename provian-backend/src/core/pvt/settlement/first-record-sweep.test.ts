import * as meter from '../../meter/meter-settlement';
import * as privateStore from '../../provenance/private-store';
import * as issuance from '../../recourse/settlement-issuance-runtime';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../__test-helpers__/fake-firestore';
import { seedFirstRecord } from '../__test-helpers__/first-record';
import { waitingFirstRecords } from '../../meter/first-record-claims';
import { runMeterClaimInlet, settleMeterClaims } from '../../meter/meter-settlement';
import { SettlementMonthPending } from '../../recourse/calendar-month';
import { OperatorRefusal, runSettlement, settlementBaseCycleId, type SettlementRunResult } from './operator-runtime';
import { runPayoutSweep } from '../../../routes/payout';
import { deferScheduledMonth } from './month-retry';
import { sweepFirstRecords } from './first-record-sweep';
import { agentWalletFirstRecordMints } from '../agent-wallet-first-record';
import { TEST_PLATFORM_VALUE } from '../genesis-award-state-machine';

jest.mock('./operator-runtime', () => ({
  ...jest.requireActual('./operator-runtime'), runSettlement: jest.fn(), summarizeSettlementRun: () => ({}),
}));
const run = jest.mocked(runSettlement);
const now = Date.UTC(2028, 1, 1);
function result(stopped = false): SettlementRunResult {
  return { dryRun: false, lane: 'standard', standardLaneAdmission: { admitted: true },
    settlement: { outcome: stopped ? 'stopped' : 'completed', stopReason: stopped ? 'resumption_abort' : 'backlog_exhausted' },
  } as SettlementRunResult;
}
beforeEach(() => {
  run.mockReset();
  jest.spyOn(issuance, 'issuancePayeeHold').mockResolvedValue(null);
  jest.spyOn(Date, 'now').mockReturnValue(now);
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

it('does not enter the chain/key/lease runtime for unrelated work, a test registration, zero points or a forged marker', async () => {
  const fake = createFakeFirestore(), db = fake as unknown as Firestore;
  await seedFirstRecord(db, 1, 'ai_conversation');
  const mints = agentWalletFirstRecordMints({ createdAtMs: now, wallet: { platform: TEST_PLATFORM_VALUE } });
  expect(mints).toBe(false);
  await seedFirstRecord(db, 2, 'agent_wallet_created', { status: mints ? 'eligible' : 'record_only' });
  await seedFirstRecord(db, 3, 'wallet_created', { points: '0' });
  await seedFirstRecord(db, 4, 'wallet_created', { status: 'pending_compliance' });
  await sweepFirstRecords(db);
  expect(run).not.toHaveBeenCalled();
  expect([...fake.store.keys()].some(k => k.includes('lease'))).toBe(false);
  // RED against a permanently disabled sweep, with the paid runtime absent.
  await seedFirstRecord(db, 5);
  run.mockResolvedValue(result());
  await runPayoutSweep({ db, payoutDeps: () => null });
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0].firstRecords?.payouts.size).toBe(1);
});

it.each(['busy', 'month', 'crash'])('retries the same payout after %s and goes idle after writeback', async failure => {
  const db = createFakeFirestore() as unknown as Firestore;
  await seedFirstRecord(db, 11, 'agent_wallet_created', { timestamp: now - 30_000 });
  const paid: string[] = [];
  run.mockImplementation(async options => {
    const scope = options.firstRecords!;
    expect(options).toMatchObject({ lane: 'standard', dryRun: false });
    expect(options.payee).toBeUndefined();
    if (failure === 'month' && run.mock.calls.length === 1) throw new SettlementMonthPending();
    await runMeterClaimInlet(db, { nowMs: now, firstRecords: scope });
    if (run.mock.calls.length === 1) {
      if (failure === 'busy') throw new OperatorRefusal('settlement_run_in_progress', 'busy');
      throw new Error('process died');
    }
    paid.push(...scope.payouts.keys());
    await settleMeterClaims(db, { claimKeys: paid, batchId: 'batch', txHash: 'hash', nowMs: now });
    return result();
  });
  if (failure === 'crash') await expect(sweepFirstRecords(db)).rejects.toThrow('process died');
  else await sweepFirstRecords(db);
  expect(paid).toHaveLength(0);
  await sweepFirstRecords(db);
  await sweepFirstRecords(db);
  expect(run).toHaveBeenCalledTimes(2);
  expect(paid).toHaveLength(1);
  expect(paid).toEqual([...run.mock.calls[0][0].firstRecords!.payouts.keys()]);
  expect((await waitingFirstRecords(db, now)).payouts.size).toBe(0);
});

it('runs after both other tasks fail and alarms on a stopped run and a wait over an hour', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  await seedFirstRecord(db, 12, 'wallet_created', { timestamp: now - 3_600_001 });
  await deferScheduledMonth(db, 'standard');
  const payoutDeps = jest.fn(() => { throw new Error('fee service offline'); });
  run.mockRejectedValueOnce(new Error('retry failed')).mockResolvedValueOnce(result(true));
  await expect(runPayoutSweep({ db, payoutDeps })).rejects.toThrow('first_record_settlement_stopped');
  expect(payoutDeps).toHaveBeenCalledTimes(1);
  expect(run.mock.calls.map(([o]) => !!o.firstRecords)).toEqual([false, true]);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('SCHEDULED ALARM first record unpaid'), expect.anything());
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('SCHEDULED ALARM first records'), expect.anything());
  expect((await waitingFirstRecords(db, now)).payouts.size).toBe(1);
});

it('uses independent limits for all 144 sweep slots, the daily run and a paid payout', () => {
  const firstRecords = { inletKeys: [], payouts: new Map<string, string>(), oldestMs: now };
  const slots = new Set(Array.from({ length: 144 }, (_, i) => settlementBaseCycleId(4, now + i * 600_000, { firstRecords })));
  expect(slots.size).toBe(144);
  expect(settlementBaseCycleId(4, now, {})).toBe('epoch4-2028-02-01');
  expect(slots.has(settlementBaseCycleId(4, now, {}))).toBe(false);
  expect(slots.has(settlementBaseCycleId(4, now, { payee: { requestId: 'first-1', address: 'a' } }))).toBe(false);
  expect(settlementBaseCycleId(4, now + 599_999, { firstRecords })).toBe(settlementBaseCycleId(4, now, { firstRecords }));
});

it('advances a bounded cutover cursor without delaying fresh seals or re-marking a payment', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  for (let i = 100; i < 127; i++) await seedFirstRecord(db, i, 'wallet_created', { marked: false });
  const first = await waitingFirstRecords(db, now);
  expect(first.payouts.size).toBe(25);
  await runMeterClaimInlet(db, { nowMs: now, firstRecords: first });
  await settleMeterClaims(db, { claimKeys: [...first.payouts.keys()], batchId: 'a', txHash: 'tx', nowMs: now });
  await seedFirstRecord(db, 1);
  const rest = await waitingFirstRecords(db, now);
  expect(rest.payouts.size).toBe(3);
  for (const id of rest.payouts.keys()) expect(first.payouts.has(id)).toBe(false);
  expect((await waitingFirstRecords(db, now)).payouts).toEqual(rest.payouts);
});

it('does not wake the signer for a held ledger claim, then retries it at release', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  await seedFirstRecord(db, 65, 'wallet_created', { timestamp: now - 4_000_000 });
  const firstRecords = await waitingFirstRecords(db, now);
  const [payout] = firstRecords.payouts.keys();
  await runMeterClaimInlet(db, { nowMs: now, firstRecords });
  await db.collection('pvt9_claim_ledger_v1').doc(payout + '#sole').update({ hold: { retry_at_ms: now + 1 } });
  await sweepFirstRecords(db);
  expect(run).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
  expect((await waitingFirstRecords(db, now + 1)).payouts).toEqual(firstRecords.payouts);
});

it.each(['registration', 'ledger'])('starts the alarm at release of the %s hold', async kind => {
  const db = createFakeFirestore() as unknown as Firestore;
  const { claim } = await seedFirstRecord(db, 70, 'wallet_created', { timestamp: now - 8_000_000 });
  if (kind === 'registration') {
    await db.collection('meter_pending_claims_v1').doc(claim.claim_key).update({ created_at_ms: now });
  } else {
    const firstRecords = await waitingFirstRecords(db, now);
    await runMeterClaimInlet(db, { firstRecords, nowMs: now - 4_000_000 });
    const [id] = firstRecords.payouts.keys();
    await db.collection('pvt9_claim_ledger_v1').doc(id + '#sole').update({ hold: { retry_at_ms: now } });
  }
  run.mockResolvedValue(result());
  await sweepFirstRecords(db);
  expect(run).toHaveBeenCalledTimes(1);
  expect(console.error).not.toHaveBeenCalled();
  jest.mocked(Date.now).mockReturnValue(now + 3_600_001);
  await sweepFirstRecords(db);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('first record unpaid'), { oldestMs: now, waiting: 1 });
});

it.each(['held', 'demoted'])('does not alarm for an old mixed payout that is %s', async kind => {
  const db = createFakeFirestore() as unknown as Firestore;
  const { claim } = await seedFirstRecord(db, 71);
  const mixed = 'mp_' + '9'.repeat(48);
  await db.collection('meter_pending_claims_v1').doc(claim.claim_key).update({ state: 'aggregated', payout_key: mixed });
  const ledger = db.collection('pvt9_claim_ledger_v1').doc(mixed + '#sole');
  await ledger.set(kind === 'held' ? { hold: { retry_at_ms: now + 1 } } : { bug_demoted_at_ms: now });
  await sweepFirstRecords(db);
  expect(console.error).not.toHaveBeenCalled();
  await ledger.set({ settled: false });
  await sweepFirstRecords(db);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('mixed payout'));
  expect(run).not.toHaveBeenCalled();
});

it('repairs old-writer registrations even after cutover and never rescans pending work', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  await sweepFirstRecords(db);
  expect((await db.collection('meter_pending_index_coverage_v1').doc('first_records').get()).get('complete')).toBe(true);
  expect(issuance.issuancePayeeHold).not.toHaveBeenCalled();
  await seedFirstRecord(db, 72, 'wallet_created', { marked: false, timestamp: now });
  await seedFirstRecord(db, 73, 'agent_wallet_created', { marked: false, timestamp: now });
  await seedFirstRecord(db, 74, 'ai_conversation', { marked: false, timestamp: now });
  run.mockResolvedValue(result());
  await sweepFirstRecords(db);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0].firstRecords?.payouts.size).toBe(2);
});

it('repairs an interrupted chain-evidence writeback without the signer or a payee probe', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  const { claim } = await seedFirstRecord(db, 75);
  const firstRecords = await waitingFirstRecords(db, now);
  const [payout] = firstRecords.payouts.keys();
  await runMeterClaimInlet(db, { firstRecords, nowMs: now - 50_000 });
  await db.collection('pvt9_claim_ledger_v1').doc(payout + '#sole').update({
    settled: true, settled_at: now - 5000, settled_via: 'chain_evidence',
    chain_settlement_evidence: { safe_block: 123, recorded_at_ms: now - 5000, concluding_batch_id: null, reason: 'paid' },
  });
  run.mockResolvedValue(result());
  await sweepFirstRecords(db);
  await sweepFirstRecords(db);
  expect(run).not.toHaveBeenCalled();
  expect(issuance.issuancePayeeHold).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
  for (const id of [claim.claim_key, payout]) {
    expect((await db.collection('meter_pending_claims_v1').doc(id).get()).data()).toMatchObject({
      state: 'settled', settled_at_ms: now - 5000, settled_via: 'pvt9_chain_evidence',
    });
  }
});

it('excludes withheld payees, retries on release, and only alarms after a payable hour', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  const { payee } = await seedFirstRecord(db, 76, 'wallet_created', { timestamp: now - 8_000_000 });
  const hold = jest.mocked(issuance.issuancePayeeHold);
  hold.mockImplementation(async (_, address) => address === payee ? 'pending' : null);
  run.mockResolvedValue(result());
  await sweepFirstRecords(db);
  expect(run).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
  await seedFirstRecord(db, 77, 'agent_wallet_created', { timestamp: now });
  await sweepFirstRecords(db);
  expect(run).toHaveBeenCalledTimes(1);
  const scope = run.mock.calls[0][0].firstRecords!;
  expect(scope.payouts.size).toBe(1);
  await runMeterClaimInlet(db, { firstRecords: scope, nowMs: now });
  await settleMeterClaims(db, { claimKeys: [...scope.payouts.keys()], batchId: 'batch', txHash: 'tx', nowMs: now });
  hold.mockResolvedValue(null);
  jest.mocked(Date.now).mockReturnValue(now + 600_000);
  await sweepFirstRecords(db);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1][0].firstRecords?.oldestMs).toBe(now + 600_000);
  expect(console.error).not.toHaveBeenCalled();
  jest.mocked(Date.now).mockReturnValue(now + 4_200_001);
  await sweepFirstRecords(db);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('first record unpaid'), { oldestMs: now + 600_000, waiting: 1 });
});

it('bounds each repair page and wraps to an old writer behind the cursor', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  await sweepFirstRecords(db);
  for (let i = 101; i <= 105; ++i) await seedFirstRecord(db, i, 'wallet_created', { marked: false });
  expect((await waitingFirstRecords(db, now)).payouts.size).toBe(2);
  await seedFirstRecord(db, 100, 'wallet_created', { marked: false });
  for (const expected of [4, 5, 6]) expect((await waitingFirstRecords(db, now)).payouts.size).toBe(expected);
});

it('does not use a different kernel claim as evidence for a writeback', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  const { claim } = await seedFirstRecord(db, 78);
  const firstRecords = await waitingFirstRecords(db, now);
  const [payout] = firstRecords.payouts.keys();
  await runMeterClaimInlet(db, { firstRecords, nowMs: now });
  await db.collection('pvt9_claim_ledger_v1').doc(payout + '#sole').update({
    settled: true, settled_at: now, settled_via: 'chain_evidence', claim_id: '0x' + 'a'.repeat(64),
    chain_settlement_evidence: { safe_block: 123, recorded_at_ms: now, concluding_batch_id: null, reason: 'paid' },
  });
  await sweepFirstRecords(db);
  expect(run).not.toHaveBeenCalled();
  expect(issuance.issuancePayeeHold).not.toHaveBeenCalled();
  expect((await db.collection('meter_pending_claims_v1').doc(claim.claim_key).get()).get('state')).toBe('aggregated');
});

it('isolates an unreadable issuance check from the other payee and retries it', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  const { payee } = await seedFirstRecord(db, 79, 'wallet_created', { timestamp: now });
  await seedFirstRecord(db, 80, 'agent_wallet_created', { timestamp: now });
  const hold = jest.mocked(issuance.issuancePayeeHold);
  hold.mockImplementation(async (_, address) => {
    if (address === payee) throw new Error('read failed');
    return null;
  });
  run.mockResolvedValue(result());
  await sweepFirstRecords(db);
  expect(run.mock.calls[0][0].firstRecords?.payouts.size).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('SCHEDULED ALARM first record issuance check'));
  hold.mockResolvedValue(null);
  await sweepFirstRecords(db);
  expect(run.mock.calls[1][0].firstRecords?.payouts.size).toBe(2);
});

it.each(['decode', 'expand', 'parse'])('passes a broken act key during %s and pays the healthy page', async failure => {
  const fake = createFakeFirestore(), db = fake as unknown as Firestore;
  await sweepFirstRecords(db); // two rows per repair page
  const bad = await seedFirstRecord(db, 101, 'wallet_created', { marked: false, timestamp: now });
  const good = await seedFirstRecord(db, 102, 'wallet_created', { marked: false, timestamp: now });
  const keys = 'meter_act_keys_v1';
  const ref = db.collection(keys).doc(bad.id);
  if (failure === 'parse') await ref.update({ row: null });
  if (failure === 'expand') await ref.update({ _meter_key_page: 'bad' });
  const collection = fake.collection.bind(fake);
  const fail = () => { throw new Error('private ' + bad.id); };
  jest.spyOn(fake, 'collection').mockImplementation(name => {
    const col = collection(name);
    if (name === keys && failure === 'expand') {
      const doc = col.doc.bind(col);
      col.doc = id => id === bad.id ? { ...doc(id), get: fail } : doc(id);
    }
    if (name === keys && failure === 'decode') {
      const where = col.where.bind(col);
      col.where = (...args) => {
        const query = where(...args);
        const read = query.get.bind(query);
        query.get = async () => {
          const page = await read();
          for (const doc of page.docs) if (doc.id === bad.id) doc.data = fail;
          return page;
        };
        return query;
      };
    }
    return col;
  });
  // Other consumers of the shared page reader still fail closed on decode.
  if (failure === 'decode') await expect(privateStore.readPrivateEqualityPage(
    db, keys, { action_type: 'wallet_created' }, null, 2,
  )).rejects.toThrow('private');
  run.mockImplementation(async ({ firstRecords }) => {
    await runMeterClaimInlet(db, { firstRecords, nowMs: now });
    await settleMeterClaims(db, { claimKeys: [...firstRecords!.payouts.keys()], batchId: 'batch', txHash: 'tx', nowMs: now });
    return result();
  });
  await sweepFirstRecords(db);
  expect(run.mock.calls[0][0].firstRecords?.inletKeys).toEqual([good.claim.claim_key]);
  expect(fake.store.get('meter_pending_claims_v1/' + good.claim.claim_key)?.state).toBe('settled');
  expect(fake.store.get('meter_pending_claims_v1/' + bad.claim.claim_key)?.state).toBe('pending');
  expect(fake.store.get('meter_pending_index_coverage_v1/first_records')?.wallet_created).toBe(good.id);
  expect(jest.mocked(console.error).mock.calls).toEqual([['[pvt9-settlement-run] SCHEDULED ALARM first record carry failed']]);
});

it.each(['coverage', 'page'])('still pays marked records after a %s read failure without completing cutover', async failure => {
  const fake = createFakeFirestore(), db = fake as unknown as Firestore;
  const old = await seedFirstRecord(db, 103, 'wallet_created', { marked: false, timestamp: now });
  const marked = await seedFirstRecord(db, 104, 'agent_wallet_created', { timestamp: now });
  if (failure === 'coverage') {
    jest.spyOn(fake, 'collection').mockImplementationOnce(() => { throw new Error('private coverage failure'); });
  } else jest.spyOn(privateStore, 'readPrivateEqualityPage').mockRejectedValueOnce(new Error('private page failure'));
  run.mockResolvedValue(result());
  await sweepFirstRecords(db);
  expect(run.mock.calls[0][0].firstRecords?.inletKeys).toEqual([marked.claim.claim_key]);
  expect(fake.store.get('meter_pending_index_coverage_v1/first_records')?.complete).not.toBe(true);
  expect(jest.mocked(console.error).mock.calls).toEqual([['[pvt9-settlement-run] SCHEDULED ALARM first record repair scan failed']]);
  await sweepFirstRecords(db);
  expect(run.mock.calls[1][0].firstRecords?.inletKeys).toContain(old.claim.claim_key);
  expect(fake.store.get('meter_pending_index_coverage_v1/first_records')?.complete).toBe(true);
});

it('isolates a failed chain writeback and retries it without re-paying its member', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  const paid = await seedFirstRecord(db, 105, 'agent_wallet_created', { timestamp: now });
  const firstRecords = await waitingFirstRecords(db, now);
  await runMeterClaimInlet(db, { firstRecords, nowMs: now });
  const [id] = firstRecords.payouts.keys();
  await db.collection('pvt9_claim_ledger_v1').doc(id + '#sole').update({
    settled: true, settled_at: now, settled_via: 'chain_evidence',
    chain_settlement_evidence: { safe_block: 123, recorded_at_ms: now, concluding_batch_id: null, reason: 'paid' },
  });
  const good = await seedFirstRecord(db, 106, 'wallet_created', { timestamp: now });
  jest.spyOn(meter, 'settleMeterClaims').mockRejectedValueOnce(new Error('private ' + paid.payee));
  run.mockResolvedValue(result());
  await sweepFirstRecords(db);
  expect(run.mock.calls[0][0].firstRecords?.inletKeys).toEqual([good.claim.claim_key]);
  expect(jest.mocked(console.error).mock.calls).toEqual([['[pvt9-settlement-run] SCHEDULED ALARM first record chain writeback failed']]);
  await sweepFirstRecords(db);
  expect(run.mock.calls[1][0].firstRecords?.inletKeys).toEqual([good.claim.claim_key]);
  expect((await db.collection('meter_pending_claims_v1').doc(paid.claim.claim_key).get()).get('state')).toBe('settled');
});
