/**
 * AN AGENT WALLET'S FIRST RECORD, end to end: the real `recordPEAccrual` seal against the live
 * signed template, then the real settlement inlet source that the daily run reads.
 *
 * RED controls, in suite: without the registration route's verdict the same act mints nothing; an
 * agent born linked to a person still receives the whole record; the same agent's ordinary work
 * IS split, so the linked fixture is a real link and not a fixture that could never split.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import type { FakeFirestore } from './__test-helpers__/fake-firestore';
import type { BeneficiaryCacheEntry } from './beneficiary';
import { ORDINARY_ACCRUAL_REPLAY_SOURCE } from './cutover/ordinary-accrual-intake';

let mockDb: FakeFirestore;
jest.mock('firebase-admin', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createFakeFirestore: mk } = require('./__test-helpers__/fake-firestore');
  const db = mk();
  mockDb = db;
  const firestore = Object.assign(() => db, { FieldValue: { increment: (n: number) => ({ __increment: n }) } });
  return { __esModule: true, default: { firestore }, firestore };
});
jest.mock('../../cache', () => ({
  cache: {
    getUserDailyPECountStrict: jest.fn(async () => 0),
    getUserActionTypeCountStrict: jest.fn(async () => 0),
    isArtifactHashSeen: async () => false,
    recordArtifactHash: async () => {},
    incrementUserActionTypeCount: jest.fn(async () => 1),
    incrementHourlyPECount: jest.fn(async () => {}),
    commitPEAccountingCountersOnce: jest.fn(async () => ({ idempotent: false })),
  },
  CacheUnavailableError: class CacheUnavailableError extends Error {},
}));
const HUMAN_ADDR = `0x${'c7'.repeat(20)}`;
const LINKED: BeneficiaryCacheEntry = {
  linked: true, humanWalletId: 'wallet_person', humanUserId: 'user_person', humanAddress: HUMAN_ADDR, agentShareBps: 2_000,
} as BeneficiaryCacheEntry;
const mockResolveBeneficiary = jest.fn<(...a: unknown[]) => Promise<BeneficiaryCacheEntry>>();
jest.mock('./beneficiary', () => ({ resolveBeneficiary: mockResolveBeneficiary }));
jest.mock('../jurisdiction/jurisdiction-policy', () => ({ getJurisdictionPolicy: async () => 'immediate' }));
jest.mock('./delegation-pe', () => ({ isDelegationQualifying: () => false, createDelegationPE: async () => {} }));
jest.mock('../provenance/pe-type-catalog', () => ({
  getCategoryForActionType: async () => 'infrastructure',
  recordActionTypeObservation: async () => {},
}));
jest.mock('../foundation-membership/client', () => ({
  loadFoundationMembershipConfig: () => ({ enabled: false }),
  queueInitialMembershipGrants: async () => {},
}));

// eslint-disable-next-line import/first
import { recordPEAccrual, type RecordPEAccrualParams } from '../../pvt-accrual';
// eslint-disable-next-line import/first
import { ORDINARY_ACCRUAL_INTAKE_COLLECTION, buildOrdinaryAccrualIntake } from './cutover/ordinary-accrual-intake';
// eslint-disable-next-line import/first
import { resolvePayee, splitFromResolution } from './settlement/claim-inlet-source';
// eslint-disable-next-line import/first
import type { SettlementDb } from './settlement/durable-settlement-store';
// eslint-disable-next-line import/first
import { AGENT_WALLET_FIRST_RECORD_START_MS } from './agent-wallet-first-record';

const AGENT = 'agent_new';
const WALLET = 'wallet_aw_new';
const ADDR = `0x${'d1'.repeat(20)}`;
const TWENTY = 20n * 10n ** 18n;

function birth(over: Partial<RecordPEAccrualParams> = {}): RecordPEAccrualParams {
  return {
    peId: 'pe_birth', userId: AGENT, actionType: 'agent_wallet_created',
    integrationSource: 'agent_bank_generate_pe', attestationDepth: 'software', peHash: 'h_pe_birth',
    timestamp: AGENT_WALLET_FIRST_RECORD_START_MS, durableReplaySource: ORDINARY_ACCRUAL_REPLAY_SOURCE,
    walletAddress: ADDR, ownerType: 'agent', agentWalletFirstRecord: true, ...over,
  } as RecordPEAccrualParams;
}
async function seal(params: RecordPEAccrualParams): Promise<Record<string, unknown>> {
  mockDb.store.set(`${ORDINARY_ACCRUAL_INTAKE_COLLECTION}/${params.peId}`, {
    ...buildOrdinaryAccrualIntake({ prevHash: `prev_${params.peId}`, peHash: params.peHash, accrualParams: params }),
  });
  await recordPEAccrual(params);
  const row = mockDb.store.get(`pe_history/${params.peId}`) as Record<string, unknown> | undefined;
  if (!row) throw new Error('no sealed row');
  return row;
}
const pointsOf = (row: Record<string, unknown>): bigint =>
  BigInt((row.economic_snapshot as { recordPointsAtomic: string } | null)?.recordPointsAtomic ?? '0');

beforeEach(() => {
  mockDb.store.clear();
  mockResolveBeneficiary.mockResolvedValue(LINKED);
  mockDb.store.set(`agent_wallets/${WALLET}`, { id: WALLET, agent_id: AGENT, address: ADDR, status: 'active' });
});

describe('an agent wallet\'s first record', () => {
  it('seals eligible at exactly 20 PVT, whole, for an agent born linked to a person', async () => {
    const row = await seal(birth());
    expect(row.mint_disposition).toBe('eligible');
    expect(pointsOf(row)).toBe(TWENTY);
    expect(row.beneficiary_routing_snapshot ?? null).toBeNull();
    expect(row.pvt_split ?? null).toBeNull();

    const payee = await resolvePayee(mockDb as unknown as SettlementDb, row, TWENTY.toString(), 'pe_birth');
    if (payee.kind !== 'resolved') throw new Error(`payee refused: ${payee.reason}`);
    const split = splitFromResolution(row, TWENTY.toString(), payee);
    expect(split.legs).toEqual([expect.objectContaining({
      leg: 'sole', contributor: ADDR, bps: 10_000, record_points_atomic: TWENTY.toString(),
    })]);
  });

  it('CONTROL: the same linked agent\'s ordinary work is routed to its person', async () => {
    const row = await seal(birth({
      peId: 'pe_work', peHash: 'h_pe_work', actionType: 'agent_action', agentWalletFirstRecord: undefined,
      economicEvidenceState: 'verified', economicCanonicalEventId: 'work:1',
    }));
    expect(row.beneficiary_routing_snapshot).toMatchObject({ human_address: HUMAN_ADDR, agent_share_bps: 2_000 });
  });

  it.each([undefined, false])('RED: without the registration route\'s verdict (%s) it records and mints nothing', async (flag) => {
    const row = await seal(birth({ agentWalletFirstRecord: flag }));
    expect(row.mint_disposition).toBe('record_only');
    expect(row.mint_status).toBe('record_only');
  });

  it('RED: the verdict means nothing on any other action type', async () => {
    const row = await seal(birth({ peId: 'pe_other', peHash: 'h_pe_other', actionType: 'device_register' }));
    expect(row.mint_disposition).not.toBe('eligible');
  });
});

it.each([
  ['wallet_created', false], ['agent_wallet_created', false], ['wallet_created', true],
] as Array<[string, boolean]>)('the real %s meter commit wakes the sweep without a backfill (payee initially missing %s)', async (actionType, missing) => {
  const { buildRelayActIntake, priceRelayAct, relayPeOf } = await import('../meter/meter-relay-authored');
  const { waitingFirstRecords } = await import('../meter/first-record-claims');
  const { runMeterClaimInlet } = await import('../meter/meter-settlement');
  const db = mockDb as unknown as FirebaseFirestore.Firestore;
  const nowMs = AGENT_WALLET_FIRST_RECORD_START_MS + 1;
  const human = actionType === 'wallet_created';
  const actorId = human ? 'user_person' : AGENT;
  const wallet = { user_id: 'user_person', type: 'human', address: HUMAN_ADDR, status: 'active' };
  if (!missing) mockDb.store.set('wallets/wallet_person', wallet);
  expect((await waitingFirstRecords(db, nowMs)).payouts.size).toBe(0);
  const accrual = birth({ actionType, timestamp: nowMs, userId: actorId, throwOnError: true,
    durableReplaySource: undefined, ...(human ? { ownerType: 'human', deviceId: 'device_person', walletAddress: HUMAN_ADDR,
      agentWalletFirstRecord: undefined, integrationSource: 'human_wallet_registration' } : {}) });
  const pe = relayPeOf({ peId: accrual.peId, actorId, timestamp: nowMs, actionType, prevHash: '0'.repeat(64), content: {} });
  const intake = buildRelayActIntake({ pe, actorId, accrual, sealed: [], nowMs });
  await priceRelayAct(db, intake, { nowMs });
  if (missing) {
    const { resolveHeldAct } = await import('../meter/held-acts');
    expect((await waitingFirstRecords(db, nowMs)).payouts.size).toBe(0);
    expect((await resolveHeldAct(db, pe.pe_id, {}, { nowMs })).outcome).toBe('promotion_refused');
    expect((await waitingFirstRecords(db, nowMs)).payouts.size).toBe(0);
    mockDb.store.set('wallets/wallet_person', wallet);
    expect((await resolveHeldAct(db, pe.pe_id, {}, { nowMs })).outcome).toBe('promoted');
  }
  const firstRecords = await waitingFirstRecords(db, nowMs);
  expect(firstRecords.payouts.size).toBe(1);
  const [payout] = firstRecords.payouts.keys();
  expect((await runMeterClaimInlet(db, { firstRecords, nowMs })).registered).toBe(1);
  expect(mockDb.store.get('pvt9_claim_ledger_v1/' + payout + '#sole')).toMatchObject({
    contributor: human ? HUMAN_ADDR : ADDR, first_record: true, record_points_atomic: TWENTY.toString(),
  });
  // RED: replay can neither create a second payout nor register the same one twice.
  await priceRelayAct(db, intake, { nowMs });
  expect((await waitingFirstRecords(db, nowMs)).payouts).toEqual(firstRecords.payouts);
  expect((await runMeterClaimInlet(db, { firstRecords, nowMs })).registered).toBe(0);
});
