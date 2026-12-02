/**
 * One machine, one model-response lane, through the LIVE accrual and the real fence.
 *
 * On a device that metered both process-lane commands and session-file responses, the act that
 * overlaps the other lane in time is the same work seen twice: `checkDeviceLaneFence` reports it,
 * and the accrual seals it `record_only` (`device_lane_overlap_record_only`) with its points kept.
 * RED controls: the same act without the overlap flag seals eligible (the seal is the flag's, not
 * the lane's); the fence reports the overlap whichever side arrives second, never for acts on one
 * lane alone, and an overlapping act moves no boundary.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

import type { FakeFirestore } from './core/pvt/__test-helpers__/fake-firestore';

// Realistic fake Firestore singleton shared by recordPEAccrual + writePEHistory
// + resumeDurableAccrualEffects, so the co-committed pvt_accrual_effects outbox
// is a real document the replay can consume.
let mockDb: FakeFirestore;
jest.mock('firebase-admin', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createFakeFirestore: mk } = require('./core/pvt/__test-helpers__/fake-firestore');
  const db = mk();
  mockDb = db;
  const firestore = Object.assign(() => db, {
    FieldValue: { increment: (n: number) => ({ __increment: n }) },
  });
  return { __esModule: true, default: { firestore }, firestore };
});

const incrementHourlyPECount = jest.fn<(...a: unknown[]) => Promise<void>>();
jest.mock('./cache', () => ({
  __esModule: true,
  cache: {
    getUserDailyPECountStrict: async () => 0,
    getUserActionTypeCountStrict: async () => 0,
    isArtifactHashSeen: async () => false,
    recordArtifactHash: async () => undefined,
    incrementHourlyPECount: (...a: unknown[]) => incrementHourlyPECount(...a),
    commitPEAccountingCountersOnce: async () => ({ idempotent: false }),
    isEnabled: () => true,
  },
  CacheUnavailableError: class CacheUnavailableError extends Error {},
}));

jest.mock('./core/pvt/beneficiary', () => ({
  __esModule: true,
  resolveBeneficiary: async () => ({
    linked: false,
    humanWalletId: null,
    humanUserId: null,
    humanAddress: null,
    agentShareBps: null,
  }),
}));

jest.mock('./core/jurisdiction/jurisdiction-policy', () => ({
  __esModule: true,
  getJurisdictionPolicy: async () => 'immediate',
}));

jest.mock('./core/pvt/delegation-pe', () => ({
  __esModule: true,
  isDelegationQualifying: () => false,
  createDelegationPE: async () => undefined,
}));

const recordActionTypeObservation = jest.fn<(...a: unknown[]) => Promise<void>>();
jest.mock('./core/provenance/pe-type-catalog', () => ({
  __esModule: true,
  recordActionTypeObservation: (...a: unknown[]) => recordActionTypeObservation(...a),
  getCategoryForActionType: async () => 'agent',
}));

jest.mock('./core/foundation-membership/client', () => ({
  __esModule: true,
  loadFoundationMembershipConfig: () => ({ enabled: false }),
  queueInitialMembershipGrants: async () => undefined,
}));


// The policy must be ARMED for a speech row to be eligible at all (the fake Firestore holds no
// activation document, which reads as inactive → everything record_only).
jest.mock('./core/pvt/policy/runtime-monetary-policy', () => {
  const actual = jest.requireActual('./core/pvt/policy/runtime-monetary-policy') as Record<string, unknown>;
  return { ...actual, loadRuntimeMonetaryPolicy: async () => (actual.materializeProposedMonetaryPolicy as (n: number) => unknown)(0) };
});

import { recordPEAccrual } from './pvt-accrual';
import { ORDINARY_ACCRUAL_REPLAY_SOURCE } from './core/pvt/cutover/ordinary-accrual-intake';
import { checkDeviceLaneFence, fencedLaneOf, DEVICE_LANE_FENCES_COLLECTION } from './core/meter/device-lane-fence';
import { DAEMON_TOOL_ORCHESTRATION_LANES } from './core/provenance/device-observation-types';
import type { Firestore } from 'firebase-admin/firestore';

const USER = 'wallet_aw_lanes';
type Row = Record<string, unknown>;
const peHistory = (peId: string): Row | undefined => mockDb.store.get(`pe_history/${peId}`);
const db = (): Firestore => mockDb as unknown as Firestore;

function seedWallet(): void {
  mockDb.store.set(`wallets/wallet_${USER}`, { user_id: USER, agent_id: USER, address: '0x00000000000000000000000000000000000000ac', owner_type: 'agent' });
  mockDb.store.set(`agent_wallets/${USER}`, { id: USER, agent_id: USER, address: '0x00000000000000000000000000000000000000ac', status: 'active', owner_type: 'agent' });
}

function toolTurn(peId: string, over: Record<string, unknown> = {}) {
  return {
    peId,
    userId: USER,
    actionType: 'agent_tool_orchestration',
    integrationSource: 'agent_bank_generate_pe',
    attestationDepth: 'software',
    peHash: `hash_${peId}`,
    timestamp: Date.UTC(2026, 10, 30, 12, 0),
    jurisdiction_context: 'US',
    durableReplaySource: ORDINARY_ACCRUAL_REPLAY_SOURCE,
    witnessClass: 'relay_verified',
    economicEvidenceState: 'verified',
    ownerType: 'agent',
    walletAddress: '0x00000000000000000000000000000000000000ac',
    throwOnError: true,
    ...over,
  } as unknown as Parameters<typeof recordPEAccrual>[0];
}

beforeEach(() => {
  jest.clearAllMocks();
  recordActionTypeObservation.mockResolvedValue(undefined);
  incrementHourlyPECount.mockResolvedValue(undefined);
  mockDb.store.clear();
  mockDb.ops.length = 0;
  seedWallet();
});

describe('one machine, one model-response lane', () => {
  // The seal is applied by the accrual whatever the act's type; a speech act under a live window
  // (a row this harness can make mint with no device evidence) shows it against a row that mints.
  const MINTING = { actionType: 'commons_post_created', speechWindow: { burnId: 'b'.repeat(64), burnAmountAtomic: (10n ** 21n).toString() } };
  it('an overlapping act seals record_only (device_lane_overlap_record_only), points kept', async () => {
    await recordPEAccrual(toolTurn('pe_lane_overlap', { deviceLaneOverlap: true, ...MINTING }));
    const hist = peHistory('pe_lane_overlap') as Row;
    expect(hist.mint_disposition).toBe('record_only');
    expect(hist.disposition_reason_code).toBe('device_lane_overlap_record_only');
    expect(BigInt(String((hist.economic_snapshot as { recordPointsAtomic: string }).recordPointsAtomic))).toBeGreaterThan(0n);
  });

  it('RED control: the same act without the overlap seals eligible', async () => {
    await recordPEAccrual(toolTurn('pe_lane_clean', MINTING));
    expect((peHistory('pe_lane_clean') as Row).mint_disposition).toBe('eligible');
  });

  it('the fence keeps a command and the response behind it from both minting, whichever arrives first', async () => {
    // Command first (it started at 20), then a response that ended at 10: the response overlaps.
    expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_a', lane: 'process', atMs: 20 })).toBe(false);
    expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_a', lane: 'response', atMs: 10 })).toBe(true);
    // Response first (ended at 10), then a command that started at 20: the command overlaps.
    expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_b', lane: 'response', atMs: 10 })).toBe(false);
    expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_b', lane: 'process', atMs: 20 })).toBe(true);
  });

  it('a clean move from the process lane to the session files passes on both sides of the cut', async () => {
    for (const t of [1, 2, 3]) expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_c', lane: 'process', atMs: t })).toBe(false);
    for (const t of [5, 6, 7]) expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_c', lane: 'response', atMs: t })).toBe(false);
    // After the move, a command again (the claim file rewritten back) is the same machine's second lane.
    expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_c', lane: 'process', atMs: 8 })).toBe(true);
    // A late-arriving command from before the move still passes.
    expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_c', lane: 'process', atMs: 4 })).toBe(false);
  });

  it('RED control: one lane alone never meets the fence, and devices never share a fence', async () => {
    for (const t of [50, 10, 30]) expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_d', lane: 'response', atMs: t })).toBe(false);
    for (const t of [50, 10, 30]) expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_e', lane: 'process', atMs: t })).toBe(false);
    expect(mockDb.store.get(`${DEVICE_LANE_FENCES_COLLECTION}/dev_d`)).toMatchObject({ first_response_at_ms: 10 });
    expect(mockDb.store.get(`${DEVICE_LANE_FENCES_COLLECTION}/dev_e`)).toMatchObject({ last_process_at_ms: 50 });
  });

  it('an overlapping act moves no boundary', async () => {
    await checkDeviceLaneFence(db(), { deviceId: 'dev_f', lane: 'process', atMs: 20 });
    expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_f', lane: 'response', atMs: 5 })).toBe(true);
    // The refused response did not become the device's session boundary: a later command still passes.
    expect(await checkDeviceLaneFence(db(), { deviceId: 'dev_f', lane: 'process', atMs: 25 })).toBe(false);
  });

  it('only the process and session-file daemon lanes are fenced, by the tags the relay binds to the daemon', () => {
    expect(fencedLaneOf('agent_tool_orchestration', DAEMON_TOOL_ORCHESTRATION_LANES.process)).toBe('process');
    expect(fencedLaneOf('agent_tool_orchestration', DAEMON_TOOL_ORCHESTRATION_LANES.transcript)).toBe('response');
    // The model proxy and OTel see the same responses as session files: the process lane is
    // inert beside any of them.
    expect(fencedLaneOf('agent_tool_orchestration', DAEMON_TOOL_ORCHESTRATION_LANES.otel)).toBe('response');
    expect(fencedLaneOf('agent_tool_orchestration', DAEMON_TOOL_ORCHESTRATION_LANES.model_proxy)).toBe('response');
    expect(fencedLaneOf('agent_tool_orchestration', 'provian:something_else')).toBeNull();
    expect(fencedLaneOf('agent_tool_orchestration', undefined)).toBeNull();
    expect(fencedLaneOf('ai_conversation', DAEMON_TOOL_ORCHESTRATION_LANES.transcript)).toBeNull();
  });
});
