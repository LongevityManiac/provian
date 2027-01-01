import type { Firestore } from 'firebase-admin/firestore';
import { id, Interface } from 'ethers';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { buildPayoutClaim, buildPendingClaim } from '../meter/meter-claims';
import { METER_PENDING_CLAIMS_COLLECTION as CLAIMS } from '../meter/meter-store';
import { claimKeyOf, CLAIM_LEDGER_COLLECTION as LEDGER, SETTLEMENT_BATCHES_COLLECTION as BATCHES } from '../pvt/settlement/durable-settlement-store';
import { KERNEL_OBSERVATION_ABI } from '../pvt/settlement/settlement-chain-adapter';
import { KERNEL_SETTLEMENT_ABI } from '../pvt/settlement/settlement-cycle-runner';
import { PRIVATE_ISSUANCE_BATCHES } from '../recourse/issuance-lock';
import { isPrivateCollection, lookupFieldIndexed } from '../provenance/private-store';
import { emptyAggregateDocument, LIVE_TAIL_CLOSED_MS } from '../pvt/policy/economic-aggregate';
import { disclosedRationalFactor } from '../pvt/policy/monetary-accounting';
import { AGENT_EARNINGS as PAID, backfillAgentEarnings, backupMembers, historicalPolicy, reconcileAgentEarnings } from './agent-earnings-paid';
import { agentEarningsHandler, readAgentEarnings } from './agent-earnings';

const hash = (n: number) => '0x' + String(n).padStart(64, '0');
const wallet = '0x' + 'a'.repeat(40), other = '0x' + 'b'.repeat(40);
const policy = { kernel: other, epoch: '3', policyHash: hash(9), mintRateAtomic: '1500000000000000000', agentFoundationBps: '50' };
const now = 1800000000000, batch = hash(10);
const context = { projectedAtMs: now, globalMintRate: disclosedRationalFactor(2n, 1n, 'mintRate', 'epoch') };

function fixture(mode: 'payout' | 'topup' | 'direct' | 'legacy' | 'first' = 'payout') {
  const fake = createFakeFirestore({ strictTransactionOrder: true, rejectUndefinedValues: true });
  const db = fake as unknown as Firestore;
  const leg = mode === 'first' ? 'sole' : 'beneficiary';
  const parts = (mode === 'payout' ? ['101', '99'] : ['200']).map((points, i) => buildPendingClaim({
    claim_key: (mode === 'topup' ? 'mt_pe_1_beneficiary' : 'mb_' + String(i).repeat(48)),
    claim_id: hash(i + 1), unit: mode === 'topup' ? 'topup' : 'batch',
    batch_hash: hash(50 + i), actor_id: 'agent' + i, device_id: 'dev', leg, contributor: wallet,
    beneficiary_class: 1, record_points_atomic: points, created_at_ms: now, ready_at_ms: 0, acts: [],
  }));
  const items = parts.map(p => ({ claim_key: p.claim_key, claim_id: p.claim_id, contributor: wallet, actor_id: p.actor_id, points_atomic: p.record_points_atomic }));
  const payout = mode === 'payout' || mode === 'first' ? buildPayoutClaim({ leg, contributor: wallet, beneficiary_class: 1, members: items, created_at_ms: now }) : null;
  const backup = items.map((item, i) => ({ ...item, leg, beneficiary_class: 1, unit: parts[i].unit, payout_key: payout?.claim_key ?? null }));
  const top = payout ?? parts[0];
  const pe = mode === 'legacy' ? 'pe_old' : top.claim_key;
  const calldata = new Interface(KERNEL_SETTLEMENT_ABI).encodeFunctionData('settleStandardPEBatch',
    [batch, 3, policy.policyHash, 0, 1, [[wallet, 1, 1]], [[top.claim_id, 200]]]);
  const row = { pe_key: pe, pe_id: pe, claim_key: claimKeyOf(pe, leg), claim_id: top.claim_id, leg, settled: true,
    contributor: wallet, beneficiary_class: 1, lane: 'standard', settled_batch_id: batch, record_points_atomic: '200' };
  fake.store.set(LEDGER + '/' + row.claim_key, row);
  const source = { calldata, batch_id: batch, epoch: 3, policy_hash: policy.policyHash, status: 'confirmed', applied: true,
    lane: 'standard', cursor_start: '0', cursor_end: '1', recipient_count: 1, claim_count: 1, confirmed_tx_hash: hash(11),
    total_minted_atomic: '299', members: [{ pe_id: pe, leg, claim_id: top.claim_id }], updated_at: now, writebacks_complete: true,
    ...(mode === 'legacy' ? {} : { membership_issuance_id: hash(13) }) };
  fake.store.set(BATCHES + '/' + batch, source);
  fake.store.set(PRIVATE_ISSUANCE_BATCHES + '/' + hash(13), { status: 'committed', transactionHash: hash(11),
    batch: { id: hash(13), policy, context: { batchId: batch }, kernelCall: calldata } });
  if (mode !== 'legacy') {
    for (const p of parts) fake.store.set(CLAIMS + '/' + p.claim_key, { ...p, state: 'settled', settled_batch_id: batch,
      ...(payout ? { payout_key: payout.claim_key } : {}) });
    if (payout) fake.store.set(CLAIMS + '/' + pe, { ...payout, state: 'settled', settled_batch_id: batch, first_record: mode === 'first' });
  }
  fake.store.set('wallets/a', { type: 'human', user_id: 'me', address: wallet });
  fake.store.set('wallets/b', { type: 'human', user_id: 'someone', address: other });
  fake.store.set('agent_wallets/one', { agent_id: 'agent0', display_name: 'One', linked_human_user_id: 'me', status: 'active', address: other });
  fake.store.set('agent_wallets/two', { agent_id: 'agent1', display_name: 'Two', linked_human_user_id: 'someone', status: 'active' });
  return { db, fake, row, source, backup, total: () => fake.store.get(PAID + '/' + wallet) };
}

it.each(['direct', 'topup', 'payout'] as const)('recovers %s on the next sweep at the frozen rate and reverses once', async mode => {
  const { db, fake, total, source } = fixture(mode);
  // Simulate process exit after writeback. The old path never recorded this payment.
  expect(total()).toBeUndefined();
  expect(await reconcileAgentEarnings(db, now)).toEqual({ changed: 1, failures: 0 });
  expect(total()).toMatchObject({ paid_atomic: '297', by_agent: mode === 'payout' ? { agent0: '149', agent1: '148' } : { agent0: '297' } });
  expect(total()!.paid_atomic).not.toBe('198'); // a guessed unit rate
  expect((await reconcileAgentEarnings(db, now)).changed).toBe(0);
  expect((await backfillAgentEarnings(db, true)).written).toBe(0);
  fake.store.set(BATCHES + '/' + batch, { ...source, applied: false, reorgs: [{}], writebacks_complete: false });
  expect((await reconcileAgentEarnings(db, now)).changed).toBe(1);
  expect((await reconcileAgentEarnings(db, now)).changed).toBe(0);
  expect(total()!.paid_atomic).toBe('0');
  fake.store.set(BATCHES + '/' + batch, source);
  expect((await reconcileAgentEarnings(db, now)).changed).toBe(1);
  expect(total()!.paid_atomic).toBe('297');
});

it('ignores the sole first record, refuses a missing policy and retries without altering writeback', async () => {
  const first = fixture('first');
  expect(await reconcileAgentEarnings(first.db, now)).toEqual({ changed: 0, failures: 0 });
  expect(first.total()).toBeUndefined();
  const { db, fake, total, source } = fixture();
  const ref = PRIVATE_ISSUANCE_BATCHES + '/' + hash(13), record = fake.store.get(ref)!;
  fake.store.delete(ref);
  expect((await reconcileAgentEarnings(db, now)).failures).toBe(1);
  expect(total()).toBeUndefined();
  expect(fake.store.get(BATCHES + '/' + batch)).toEqual(source);
  expect((await reconcileAgentEarnings(db, now + 24 * 3600000)).failures).toBe(1);
  fake.store.set(ref, record);
  expect((await reconcileAgentEarnings(db, now + 48 * 3600000)).changed).toBe(1);
});

it('checks the expired payout commitment and wallet sums before writing, then survives expiry and reruns', async () => {
  const { db, fake, backup, total, row } = fixture();
  for (const k of fake.store.keys()) if (k.startsWith(CLAIMS + '/')) fake.store.delete(k);
  await expect(backfillAgentEarnings(db, true)).rejects.toThrow();
  await expect(backfillAgentEarnings(db, true, [{ ...backup[0], claim_id: hash(77) }, backup[1]])).rejects.toThrow();
  await expect(backfillAgentEarnings(db, true, [{ ...backup[0], points_atomic: '100' }, backup[1]])).rejects.toThrow();
  fake.store.set(LEDGER + '/extra', { ...row, claim_id: hash(8), contributor: other });
  await expect(backfillAgentEarnings(db, true, backup)).rejects.toThrow('ledger_mismatch');
  expect(total()).toBeUndefined();
  fake.store.delete(LEDGER + '/extra');
  expect((await backfillAgentEarnings(db, false, backupMembers(backup))).paid_atomic).toBe('297');
  expect(total()).toBeUndefined();
  expect((await backfillAgentEarnings(db, true, backup)).written).toBe(1);
  expect((await backfillAgentEarnings(db, true)).written).toBe(0);
  expect((await reconcileAgentEarnings(db, now)).changed).toBe(0);
  expect(total()!.paid_atomic).toBe('297');
});

const former = '0x' + 'f'.repeat(40);
it.each([true, false])('resolves a legacy sibling only from its own address (present %s)', async found => {
  const { db, fake, total } = fixture('legacy');
  if (found) fake.store.set(LEDGER + '/pe_old#agent', { pe_key: 'pe_old', leg: 'agent', contributor: other });
  await expect(backfillAgentEarnings(db, true, [], async () => ({ ...policy, policyHash: hash(33) }))).rejects.toThrow();
  expect(total()).toBeUndefined();
  await backfillAgentEarnings(db, true, [], async () => policy);
  expect(total()).toMatchObject(found ? { by_agent: { agent0: '297' }, other_atomic: '0' } : { by_agent: {}, other_atomic: '297' });
});

it.each([
  ['an address the agent rotated away from', [{ address: former, new_address: other, agent_id: 'agent0', wallet_id: 'one' }], 'agent0'],
  ['an address the agent moved through', [{ address: '0x' + 'e'.repeat(40), new_address: former, agent_id: 'agent0', wallet_id: 'one' }], 'agent0'],
  ['two agents on one address', [{ address: former, new_address: other, agent_id: 'agent0', wallet_id: 'one' },
    { address: '0x' + 'e'.repeat(40), new_address: former, agent_id: 'agent1', wallet_id: 'two' }], null],
  ['a record with no agent', [{ address: former, new_address: other, wallet_id: 'one' }], null],
  ['no rotation record', [], null],
])('credits a legacy payout through %s', async (_name, rows, agent) => {
  const { db, fake, total } = fixture('legacy');
  fake.store.set(LEDGER + '/pe_old#agent', { pe_key: 'pe_old', leg: 'agent', contributor: former });
  rows.forEach((row, i) => fake.store.set('agent_wallet_address_retirements_v1/r' + i, row));
  await backfillAgentEarnings(db, true, [], async () => policy);
  expect(total()).toMatchObject(agent ? { by_agent: { [agent]: '297' }, other_atomic: '0' } : { by_agent: {}, other_atomic: '297' });
});

it('only reads active registered wallets, keeps unlinked earnings, and never replaces missing projections with points', async () => {
  const { db, fake } = fixture();
  expect(isPrivateCollection(PAID)).toBe(true);
  expect(lookupFieldIndexed(PAID, 'wallet')).toBe(false);
  await expect(readAgentEarnings(db, 'me', context)).rejects.toThrow('not_initialized');
  await backfillAgentEarnings(db, true);
  const doc = emptyAggregateDocument('me');
  Object.assign(doc.roles.beneficiary, { frozen_through_ms: LIVE_TAIL_CLOSED_MS, beneficiary_input_rated_by_actor_atomic: { agent0: '200' },
    batch_pending_rated_atomic: '200' });
  await db.collection('pe_economic_aggregates').doc('me').set(doc);
  const result = (await readAgentEarnings(db, 'me', context))!;
  expect(result.agents).toHaveLength(2);
  expect(result.agents[1]).toMatchObject({ display_name: 'Two', linked: false, earned: { atomic: '148' } });
  expect(result).toMatchObject({ paid: { atomic: '297' }, pending: { atomic: '396' }, earned: { atomic: '693' } });
  for (const field of ['earned', 'pending', 'paid'] as const) {
    expect(result.agents.reduce((s, a) => s + BigInt(a[field]!.atomic), 0n)).toBe(BigInt(result[field]!.atomic));
  }
  expect(await readAgentEarnings(db, 'me', null)).toMatchObject({ earned: null, pending: null, paid: { atomic: '297' } });
  expect((await readAgentEarnings(db, 'someone', context))!.paid.atomic).toBe('0');
  fake.store.set('wallets/a', { type: 'human', user_id: 'me', address: wallet, released_at_ms: now });
  expect(await readAgentEarnings(db, 'me', context)).toBeNull();
  expect(await readAgentEarnings(db, 'someone-else', context)).toBeNull();
});

it('refuses a foreign wallet selector and reports failed reads without fabricating a zero', async () => {
  const { db } = fixture();
  const projection = jest.fn(async () => context);
  const serve = agentEarningsHandler(db, projection);
  const response = { set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
  const call = (query: object) => serve({ query, user: { id: 'me' } } as Parameters<typeof serve>[0],
    response as unknown as Parameters<typeof serve>[1]);
  await call({ wallet: other });
  expect(response.status).toHaveBeenCalledWith(403);
  expect(projection).not.toHaveBeenCalled();
  await call({});
  expect(response.status).toHaveBeenLastCalledWith(503);
  await backfillAgentEarnings(db, true);
  const doc = emptyAggregateDocument('me');
  Object.assign(doc.roles.beneficiary, { frozen_through_ms: LIVE_TAIL_CLOSED_MS, batch_pending_fixed_atomic: '100' });
  await db.collection('pe_economic_aggregates').doc('me').set(doc);
  await expect(readAgentEarnings(db, 'me', context)).rejects.toThrow('incomplete_agent_pending');
  await call({});
  expect(response.json).toHaveBeenLastCalledWith({ error: 'agent_earnings_unavailable' });
});

it('refuses a split inconsistent with live markers before changing any wallet', async () => {
  const { db, fake } = fixture();
  await reconcileAgentEarnings(db, now);
  fake.store.set(PAID + '/' + wallet, { by_agent: { agent1: '297' }, paid_atomic: '297', other_atomic: '0' });
  await expect(backfillAgentEarnings(db, true)).rejects.toThrow('marker_mismatch');
  expect(fake.store.has(PAID + '/ready')).toBe(false);
});

it('binds an older rate to the paying kernel, receipt, batch, epoch and policy hash', async () => {
  const { db } = fixture('legacy');
  const abi = new Interface(KERNEL_OBSERVATION_ABI);
  const verifier = [other, hash(4), 2];
  const payment = { transactionHash: hash(11), status: '0x1', logs: [{ address: other, topics: [
    id('SettlementBatchBound(bytes32,uint8,uint64,bytes32,uint256,uint256,bytes32,bytes32)'), batch, hash(0), hash(3),
  ] }] };
  const agree = jest.fn(async (method: string, args: readonly unknown[]) => {
    if (method === 'eth_getTransactionReceipt') return payment;
    expect(args[0]).toEqual({ to: other, data: abi.encodeFunctionData('getEpochPolicy', [3]) });
    return abi.encodeFunctionResult('getEpochPolicy', [[true, 3, 0, 1, policy.mintRateAtomic,
      0, 0, other, other, 50, verifier, verifier, policy.policyHash]]);
  });
  const load = () => backfillAgentEarnings(db, false, [], b => historicalPolicy(b, { agree }));
  expect((await load()).paid_atomic).toBe('297');
  payment.logs[0].topics[1] = hash(88);
  await expect(load()).rejects.toThrow('evidence_invalid');
});

it('blocks an unreceipted payment instead of publishing a partial total', async () => {
  const { db, fake, row } = fixture();
  await backfillAgentEarnings(db, true);
  fake.store.set(LEDGER + '/receipt_missing', { ...row, claim_id: hash(22), settled_batch_id: null });
  expect((await reconcileAgentEarnings(db, now)).failures).toBe(1);
  await expect(readAgentEarnings(db, 'me', context)).rejects.toThrow('incomplete');
  expect((await readAgentEarnings(db, 'someone', context))!.paid.atomic).toBe('0');
  await expect(backfillAgentEarnings(db, true)).rejects.toMatchObject({ counts: { ledger_without_batch: 1 } });
});

it('retries after signer work and isolates a display failure from the payout result', async () => {
  const { runPayoutSweep } = await import('../../routes/payout');
  const accounting = await import('./agent-earnings-paid');
  const { db, total } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const pass = jest.spyOn(accounting, 'reconcileAgentEarnings').mockRejectedValueOnce(Error('unavailable'));
  try {
    const deps = { db, payoutDeps: () => null };
    await expect(runPayoutSweep(deps)).resolves.toEqual({ skipped: 'payout_not_configured' });
    expect(pass).toHaveBeenCalledTimes(1);
    expect(total()).toBeUndefined();
    await expect(runPayoutSweep({ db, payoutDeps: () => { throw Error('payout_failed'); } })).rejects.toThrow('payout_failed');
    expect(total()!.paid_atomic).toBe('297');
  } finally {
    pass.mockRestore();
    log.mockRestore();
    clock.mockRestore();
  }
});

function mixed() {
  const f = fixture();
  const direct = { ...f.backup[0], claim_key: 'mb_' + '3'.repeat(48), claim_id: hash(3),
    points_atomic: '200', actor_id: 'agent2', payout_key: null };
  const member = { ...direct, contributor: other, claim_key: 'mb_' + '4'.repeat(48), claim_id: hash(4) };
  const payout = buildPayoutClaim({ leg: 'beneficiary', contributor: other, beneficiary_class: 1, members: [member], created_at_ms: now });
  const members = [...f.source.members, { pe_id: direct.claim_key, claim_id: direct.claim_id, leg: 'beneficiary' },
    { pe_id: payout.claim_key, claim_id: payout.claim_id, leg: 'beneficiary' }];
  const calldata = new Interface(KERNEL_SETTLEMENT_ABI).encodeFunctionData('settleStandardPEBatch',
    [batch, 3, policy.policyHash, 0, 3, [[wallet, 1, 2], [other, 1, 1]], members.map(m => [m.claim_id, 200])]);
  f.fake.store.set(BATCHES + '/' + batch, { ...f.source, members, calldata, cursor_end: '3', total_minted_atomic: '899',
    recipient_count: 2, claim_count: 3 });
  const ref = PRIVATE_ISSUANCE_BATCHES + '/' + hash(13), record = f.fake.store.get(ref)!;
  f.fake.store.set(ref, { ...record, batch: { ...(record.batch as object), kernelCall: calldata } });
  for (const k of f.fake.store.keys()) if (k.startsWith(CLAIMS + '/') || k.startsWith(LEDGER + '/')) f.fake.store.delete(k);
  return { ...f, direct, backup: [...f.backup, direct, { ...member, payout_key: payout.claim_key },
    { ...direct, claim_id: hash(5), claim_key: 'mb_' + '5'.repeat(48) }] };
}

it('counts missing splits, then restores two expired payouts and a direct payment across wallets', async () => {
  const { db, fake, backup, total } = mixed();
  await expect(backfillAgentEarnings(db, true)).rejects.toMatchObject({ counts: { missing_split: 3 } });
  expect(total()).toBeUndefined();
  expect(await backfillAgentEarnings(db, false, backupMembers(backup))).toMatchObject({ wallets: 2, claims: 3, paid_atomic: '891', written: 0 });
  expect(total()).toBeUndefined();
  expect((await backfillAgentEarnings(db, true, backup)).written).toBe(3);
  expect(total()).toMatchObject({ paid_atomic: '594', by_agent: { agent0: '149', agent1: '148', agent2: '297' } });
  expect(fake.store.get(PAID + '/' + other)).toMatchObject({ paid_atomic: '297', by_agent: { agent2: '297' } });
  expect((await backfillAgentEarnings(db, true)).written).toBe(0);
  expect(await reconcileAgentEarnings(db, now)).toEqual({ changed: 0, failures: 0 });
});

it.each(['direct', 'payout'] as const)('keeps %s after ledger expiry and accepts live evidence without the row', async mode => {
  const { db, fake, total, row } = fixture(mode);
  fake.store.delete(LEDGER + '/' + row.claim_key);
  expect((await backfillAgentEarnings(db)).paid_atomic).toBe('297');
  expect(await reconcileAgentEarnings(db, now)).toEqual({ changed: 1, failures: 0 });
  fake.store.set(LEDGER + '/' + row.claim_key, row);
  await reconcileAgentEarnings(db, now);
  for (const k of fake.store.keys()) if (k.startsWith(CLAIMS + '/') || k.startsWith(LEDGER + '/')) fake.store.delete(k);
  expect(await reconcileAgentEarnings(db, now)).toEqual({ changed: 0, failures: 0 });
  expect(total()!.paid_atomic).toBe('297');
});

it('limits missing evidence to the affected wallet even within one batch, then clears on repair', async () => {
  const { db, fake, direct, backup } = mixed();
  await backfillAgentEarnings(db, true, backup);
  fake.store.delete(PAID + '/paid_' + direct.claim_id);
  const prior = fake.store.get(PAID + '/' + wallet)!;
  fake.store.set(PAID + '/' + wallet, { ...prior, paid_atomic: '297', by_agent: { agent0: '149', agent1: '148' } });
  expect((await reconcileAgentEarnings(db, now)).failures).toBe(1);
  await expect(readAgentEarnings(db, 'me', context)).rejects.toThrow('incomplete');
  expect((await readAgentEarnings(db, 'someone', context))!.paid.atomic).toBe('297');
  await backfillAgentEarnings(db, true, backup);
  await reconcileAgentEarnings(db, now + 600000);
  expect((await readAgentEarnings(db, 'me', context))!.paid.atomic).toBe('594');
});

it('refuses everyone when the affected address is unknown', async () => {
  const { db, fake, row } = fixture();
  await backfillAgentEarnings(db, true);
  fake.store.set(LEDGER + '/bad', { ...row, contributor: '', settled_batch_id: null });
  await reconcileAgentEarnings(db, now);
  await expect(readAgentEarnings(db, 'someone', context)).rejects.toThrow('incomplete');
});

it('rejects a mismatched direct entry or live member and preserves all wallets on refusal', async () => {
  const { db, backup, total } = mixed();
  for (const change of [{ contributor: other }, { claim_id: hash(42) }, { points_atomic: '190' }, { beneficiary_class: 2 },
    { leg: 'agent' }, { unit: 'window' }, { payout_key: backup[0].payout_key }]) {
    const edited = backup.map((entry, i) => i === 2 ? { ...entry, ...change } : entry);
    await expect(backfillAgentEarnings(db, true, edited)).rejects.toThrow();
    expect(total()).toBeUndefined();
  }
  const live = fixture();
  await expect(backfillAgentEarnings(live.db, true, [{ ...live.backup[0], actor_id: 'wrong' }, live.backup[1]])).rejects.toThrow();
  expect(live.total()).toBeUndefined();
});

it('reports exact amounts alongside short labels, including below one hundredth', async () => {
  const { db, fake } = fixture();
  await backfillAgentEarnings(db, true);
  const due = await readAgentEarnings(db, 'me', context);
  expect(due!.paid).toEqual({ atomic: '297', formatted: '< 0.01' });
  expect(due!.pending).toEqual({ atomic: '0', formatted: '0' });
  const n = '1234995000000000000000';
  fake.store.set(PAID + '/' + wallet, { by_agent: { agent0: n }, paid_atomic: n, other_atomic: '0' });
  expect((await readAgentEarnings(db, 'me', context))!.earned).toEqual({ atomic: n, formatted: '1235' });
});

it('fails closed globally if the reconciliation scan itself fails and retries from the same cursor', async () => {
  const { db } = fixture();
  await backfillAgentEarnings(db, true);
  const original = db.collection.bind(db);
  const fault = jest.spyOn(db, 'collection').mockImplementation(name => {
    if (name === BATCHES) throw Error('scan_failed');
    return original(name);
  });
  try { await expect(reconcileAgentEarnings(db, now)).rejects.toThrow('scan_failed'); }
  finally { fault.mockRestore(); }
  await expect(readAgentEarnings(db, 'someone', context)).rejects.toThrow('incomplete');
  expect((await reconcileAgentEarnings(db, now + 600000)).failures).toBe(0);
  expect((await readAgentEarnings(db, 'someone', context))!.paid.atomic).toBe('0');
});

it('checks a surviving ledger subset against calldata before accepting any expired rows', async () => {
  const { db, fake, row, total, backup } = mixed();
  for (const change of [{ contributor: other }, { record_points_atomic: '199' }, { beneficiary_class: 2 }, { settled: false }]) {
    fake.store.set(LEDGER + '/' + row.claim_key, { ...row, ...change });
    await expect(backfillAgentEarnings(db, true, backup)).rejects.toMatchObject({ counts: { ledger_mismatch: 1 } });
    expect(total()).toBeUndefined();
  }
  fake.store.set(LEDGER + '/' + row.claim_key, row);
  expect(await backfillAgentEarnings(db, true, backup)).toMatchObject({ wallets: 2, paid_atomic: '891', written: 3 });
  const changed = backup.map((p, i) => i === 2 ? { ...p, actor_id: 'wrong' } : p);
  await expect(backfillAgentEarnings(db, true, changed)).rejects.toThrow('marker_mismatch');
});

it('rejects a wrong payout commitment even when both its parent and ledger have expired', async () => {
  const { db, backup, total } = mixed();
  await expect(backfillAgentEarnings(db, true, backup.map((p, i) => i === 0 ? { ...p, claim_id: hash(77) } : p)))
    .rejects.toMatchObject({ counts: { payout_commitment: 1 } });
  expect(total()).toBeUndefined();
});
