/**
 * An UNCONFIRMED GitLab/Bitbucket commit is not a witness of anything, and a
 * later provider confirmation resolves its commit slot exactly as an intake-time
 * confirmed delivery would have — end to end, on the REAL paths:
 *
 * - every PE is sealed by the real `recordPEAccrual` (commit-claim prep, the
 *   base-weight cross-witness decision, the takeover transaction, the incumbent
 *   corroboration write) over a fake Firestore;
 * - the held forge PE's accrual input takes its commit through the one function
 *   `generatePE` uses (`accrualCommitSha`), with the webhook's deferral;
 * - the later confirmation runs the real pending-evidence resolver sweep, its
 *   real forge arm and the real sanctioned promoter (takeover included).
 *
 * RED controls (each scenario fails on the pre-fix behaviour, where the held PE
 * took the commit's claim at intake):
 * 1. an unconfirmed (here: invented) commit never lifts another PE — the
 *    registered device incumbent is never corroborated by it;
 * 2a. device first: the held PE never demotes the eligible device PE; on
 *    confirmation it takes over exactly as an intake-time confirmed delivery does;
 * 2b. held first: the held PE neither reserves nor blocks the slot — the device
 *    PE that follows owns it and mints; on confirmation the takeover resolves it
 *    once (one eligible row), or, once the device has registered, the forge
 *    corroborates it and mints nothing.
 * 4. a METERED held forge act (sealed through the real meter seal) keeps the
 *    commit's origins on its act key exactly as an intake-confirmed act does,
 *    takes no commit claim, and after its release a later witness finds the
 *    act and those origins by the commit.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { createFakeFirestore, type FakeFirestore } from './__test-helpers__/fake-firestore';
import type { BeneficiaryCacheEntry } from './beneficiary';
import { commitWitnessedVerifiedFields } from './device-witnessed-earning';
import { commitClaimDocId } from './commit-mint-claim';
import { ORDINARY_ACCRUAL_REPLAY_SOURCE } from './cutover/ordinary-accrual-intake';

let mockDb: FakeFirestore;
jest.mock('firebase-admin', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createFakeFirestore: mk } = require('./__test-helpers__/fake-firestore');
  const db = mk();
  mockDb = db;
  const firestore = Object.assign(() => db, {
    FieldValue: { increment: (n: number) => ({ __increment: n }) },
  });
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
const mockResolveBeneficiary = jest.fn<(...a: unknown[]) => Promise<BeneficiaryCacheEntry>>(async () => ({
  linked: false, humanWalletId: null, humanUserId: null, humanAddress: null, agentShareBps: null,
}));
jest.mock('./beneficiary', () => ({ resolveBeneficiary: mockResolveBeneficiary }));
jest.mock('../jurisdiction/jurisdiction-policy', () => ({ getJurisdictionPolicy: async () => 'immediate' }));
jest.mock('./delegation-pe', () => ({ isDelegationQualifying: () => false, createDelegationPE: async () => {} }));
jest.mock('../provenance/pe-type-catalog', () => ({
  getCategoryForActionType: async () => 'compute',
  recordActionTypeObservation: async () => {},
}));
jest.mock('../foundation-membership/client', () => ({
  loadFoundationMembershipConfig: () => ({ enabled: false }),
  queueInitialMembershipGrants: async () => {},
}));

// eslint-disable-next-line import/first
import { recordPEAccrual, type RecordPEAccrualParams } from '../../pvt-accrual';
// eslint-disable-next-line import/first
import { accrualCommitSha } from '../agent-bank/pe-utils';
// eslint-disable-next-line import/first
import {
  ORDINARY_ACCRUAL_INTAKE_COLLECTION,
  buildOrdinaryAccrualIntake,
} from './cutover/ordinary-accrual-intake';
// eslint-disable-next-line import/first
import { registerClaim, type NewClaimInput, type SettlementDb } from './settlement/durable-settlement-store';
// eslint-disable-next-line import/first
import { corroborationLiftedRecordPointsAtomic } from './policy/economic-projection';
// eslint-disable-next-line import/first
import type { PEHistoryDocument } from '../../pe-history';
// eslint-disable-next-line import/first
import {
  PENDING_EVIDENCE_RESOLUTION_COLLECTION,
  sweepPendingEvidence,
  type PendingEvidenceResolverDeps,
} from './pending-evidence-resolver';
// eslint-disable-next-line import/first
import { applyPendingEvidenceVerdictToHeldAct, judgePendingEvidenceRow, type HeldPendingEvidenceRow } from './pending-evidence-resolver';
// eslint-disable-next-line import/first
import { METER_ACT_KEYS_COLLECTION, METER_HELD_ACTS_COLLECTION } from '../meter/meter-store';
// eslint-disable-next-line import/first
import type { MeterActOutcome } from '../meter/meter-seal';
// eslint-disable-next-line import/first
import type { SettlementDb as MeterPayeeDb } from './settlement/durable-settlement-store';
// eslint-disable-next-line import/first
import { findCommitOriginsBySha, findPEsByCommitSha } from '../witnesses/pe-lookup';
// eslint-disable-next-line import/first
import {
  readForgeCommitConfirmation,
  recordForgeCommitConfirmation,
  type ForgeCommitConfirmationRecord,
  type ForgeConfirmation,
} from '../witnesses/forge-commit-confirmation';

const TIMESTAMP = Date.UTC(2026, 7, 15, 12, 0);
const USER = 'contributor-1';
const COMMIT = 'deadbeef'.repeat(5);
const OTHER_COMMIT = 'cafebabe'.repeat(5);
const CONFIRMED: ForgeConfirmation = { status: 'confirmed', optionalConfirmed: [] };
const PRIVATE: ForgeConfirmation = { status: 'access_required', reason: 'repository_http_404' };
const INVENTED: ForgeConfirmation = { status: 'not_found', reason: 'commit_not_in_repository' };

interface PeRow {
  mint_status: string;
  estimatedPVT: number;
  corroboration_status?: string;
  economic_snapshot: { recordPointsAtomic: string } | null;
}

/** A body-bound daemon coding_session (compute base 1.0x). */
function daemonParams(peId: string, commit = COMMIT): RecordPEAccrualParams {
  const overlay = commitWitnessedVerifiedFields({ actionType: 'coding_session', bodyBound: true, commitSha: commit });
  return {
    peId, userId: USER, actionType: 'coding_session', integrationSource: 'device_pe_submit',
    attestationDepth: 'software', peHash: `h_${peId}`, timestamp: TIMESTAMP, isDevicePE: true,
    commitSha: commit, ...overlay,
  } as RecordPEAccrualParams;
}

/**
 * A GitLab push as the webhook hands it to `generatePE` (external-service base
 * 3.0x): confirmed → verified evidence and the commit claimed; unconfirmed →
 * held, bound to its commit as its canonical event, and its claim deferred.
 */
function gitlabParams(peId: string, confirmed: boolean, commit = COMMIT): RecordPEAccrualParams {
  return {
    peId, userId: USER, actionType: 'service:gitlab_push', integrationSource: 'agent_bank_generate_pe',
    attestationDepth: 'software', peHash: `h_${peId}`, timestamp: TIMESTAMP,
    commitSha: accrualCommitSha({ commit_sha: commit }, confirmed ? undefined : true),
    durableReplaySource: ORDINARY_ACCRUAL_REPLAY_SOURCE,
    ...(confirmed ? { economicEvidenceState: 'verified' } : { economicCanonicalEventId: commit }),
  } as RecordPEAccrualParams;
}

async function seal(params: RecordPEAccrualParams): Promise<PeRow> {
  const doc = buildOrdinaryAccrualIntake({ prevHash: `prev_${params.peId}`, peHash: params.peHash, accrualParams: params });
  mockDb.store.set(`${ORDINARY_ACCRUAL_INTAKE_COLLECTION}/${params.peId}`, { ...doc });
  await recordPEAccrual(params);
  return row(params.peId);
}
function row(peId: string): PeRow {
  const r = mockDb.store.get(`pe_history/${peId}`) as PeRow | undefined;
  if (!r) throw new Error(`no pe_history row for ${peId}`);
  return r;
}
function claimOwner(commit = COMMIT): string | undefined {
  const claim = mockDb.store.get(`commit_mint_claims/${commitClaimDocId(USER, commit)}`);
  return claim ? (claim.owner_pe_id as string) : undefined;
}
function settleable(peId: string): bigint {
  return BigInt(corroborationLiftedRecordPointsAtomic(mockDb.store.get(`pe_history/${peId}`) as unknown as PEHistoryDocument));
}
/** The record value lifted software 0.8x -> corroborated 1.0x: what a cross-witnessed winner settles. */
function lifted(peId: string): bigint {
  return (BigInt(row(peId).economic_snapshot!.recordPointsAtomic) * 10_000n) / 8_000n;
}
function eligibleCount(...peIds: string[]): number {
  return peIds.filter((id) => row(id).mint_status === 'eligible').length;
}

/** The record the webhook writes for a held PE. */
async function recordHeld(peId: string, commit = COMMIT): Promise<void> {
  const record: ForgeCommitConfirmationRecord = {
    schema_version: 'forge-commit-confirmation/v1', pe_id: peId, action_type: 'service:gitlab_push',
    provider: 'gitlab', installation_id: '100', project_path: 'group/project', commit_sha: commit,
    install_user_id: 'owner_wallet', economic_actor_id: USER, held_reason: 'access_required',
    created_at_ms: TIMESTAMP, delivery_id: `delivery_${peId}`, corroboration_owner_id: USER,
    corroboration_state: 'pending', sweep_state: null, corroboration_check_due_at_ms: null,
  };
  await recordForgeCommitConfirmation(mockDb as never, record);
}

function resolverDeps(answers: ForgeConfirmation[]): {
  deps: PendingEvidenceResolverDeps; signalled: ForgeCommitConfirmationRecord[];
} {
  const queue = [...answers];
  const signalled: ForgeCommitConfirmationRecord[] = [];
  return {
    signalled,
    deps: {
      db: mockDb as unknown as PendingEvidenceResolverDeps['db'],
      verifyChainReceipt: jest.fn(async () => ({ ok: false, reason: 'unused' })) as PendingEvidenceResolverDeps['verifyChainReceipt'],
      resolveActorAddress: jest.fn(async () => null) as PendingEvidenceResolverDeps['resolveActorAddress'],
      forgeCommitConfirmer: {
        read: (peId: string) => readForgeCommitConfirmation(mockDb as never, peId),
        confirm: async () => {
          const next = queue.shift();
          if (next === undefined) throw new Error('provider asked more often than the test allows');
          return next;
        },
        emitCorroborations: async (record) => { signalled.push(record); },
      },
    },
  };
}

async function registerDaemon(peId: string): Promise<void> {
  const ledgerRow: NewClaimInput = {
    leg: 'sole', pe_id: peId, claim_id: `0x${'1'.padStart(64, '0')}`, lane: 'standard',
    contributor: `0x${'a'.repeat(40)}`, beneficiary_class: 1, record_points_atomic: '1000000000000000000',
  };
  await registerClaim(mockDb as unknown as SettlementDb, ledgerRow, TIMESTAMP);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDb.store.clear();
  mockDb.ops.length = 0;
});

describe('1. an unconfirmed forge commit is never a witness for another PE', () => {
  it('RED: an invented commit pushed after a registered device PE never lifts it, and is refuted for good', async () => {
    const daemon = await seal(daemonParams('pe-daemon'));
    expect(daemon.mint_status).toBe('eligible');
    await registerDaemon('pe-daemon');

    const held = await seal(gitlabParams('pe-gitlab', false));
    expect(held.mint_status).toBe('pending_evidence');
    // No cross-witness lift for the device PE from a commit nobody confirmed.
    expect(row('pe-daemon').corroboration_status).toBe('none');
    expect(settleable('pe-daemon')).toBe(BigInt(row('pe-daemon').economic_snapshot!.recordPointsAtomic));
    expect(claimOwner()).toBe('pe-daemon');

    await recordHeld('pe-gitlab');
    const { deps, signalled } = resolverDeps([INVENTED]);
    const result = await sweepPendingEvidence(deps, { nowMs: TIMESTAMP + 3_600_000 });
    expect(result.refused_provider_commit_not_found).toBe(1);
    expect(row('pe-daemon').corroboration_status).toBe('none');
    expect(row('pe-gitlab').mint_status).toBe('pending_evidence');
    expect(signalled).toHaveLength(0);
  });

  it('once confirmed, the late forge witness corroborates the registered device PE (the intake-time rule) and mints nothing', async () => {
    await seal(daemonParams('pe-daemon'));
    await registerDaemon('pe-daemon');
    await seal(gitlabParams('pe-gitlab', false));
    await recordHeld('pe-gitlab');
    const { deps, signalled } = resolverDeps([CONFIRMED]);
    const result = await sweepPendingEvidence(deps, { nowMs: TIMESTAMP + 3_600_000 });
    expect(result.confirmed_corroborates_incumbent).toBe(1);
    expect(row('pe-daemon').mint_status).toBe('eligible');
    expect(row('pe-daemon').corroboration_status).toBe('service_grant_attested');
    expect(row('pe-gitlab').mint_status).toBe('pending_evidence');
    expect(claimOwner()).toBe('pe-daemon');
    expect((await mockDb.collection(PENDING_EVIDENCE_RESOLUTION_COLLECTION).doc('pe-gitlab').get()).data())
      .toMatchObject({ outcome: 'confirmed_corroborates_incumbent' });
    expect(signalled.map((r) => r.pe_id)).toEqual(['pe-gitlab']);

    // The same delivery confirmed at intake: the identical outcome.
    await seal(daemonParams('pe-daemon-b', OTHER_COMMIT));
    await registerClaim(mockDb as unknown as SettlementDb, {
      leg: 'sole', pe_id: 'pe-daemon-b', claim_id: `0x${'2'.padStart(64, '0')}`, lane: 'standard',
      contributor: `0x${'a'.repeat(40)}`, beneficiary_class: 1, record_points_atomic: '1000000000000000000',
    }, TIMESTAMP);
    const intake = await seal(gitlabParams('pe-gitlab-b', true, OTHER_COMMIT));
    expect(intake.mint_status).toBe('corroborated_duplicate');
    expect(row('pe-daemon-b').corroboration_status).toBe('service_grant_attested');
    // Both incumbents carry the same lift (each priced at its own sealed record value).
    expect(settleable('pe-daemon')).toBe(lifted('pe-daemon'));
    expect(settleable('pe-daemon-b')).toBe(lifted('pe-daemon-b'));
  });
});

describe('2a. device first: the held PE never demotes it; confirmation takes over as at intake', () => {
  it('RED: the eligible device PE keeps the slot while the forge PE is held, then the confirmed forge takes over once', async () => {
    const daemon = await seal(daemonParams('pe-daemon'));
    expect(daemon.mint_status).toBe('eligible');

    const held = await seal(gitlabParams('pe-gitlab', false));
    expect(held.mint_status).toBe('pending_evidence');
    // Neither demoted nor displaced by an unconfirmed commit.
    expect(row('pe-daemon').mint_status).toBe('eligible');
    expect(claimOwner()).toBe('pe-daemon');
    expect(row('pe-gitlab').corroboration_status).toBe('none');

    await recordHeld('pe-gitlab');
    const { deps } = resolverDeps([PRIVATE, CONFIRMED]);
    expect((await sweepPendingEvidence(deps, { nowMs: TIMESTAMP + 1_000 })).awaiting_provider_read_access).toBe(1);
    expect(row('pe-daemon').mint_status).toBe('eligible');

    const result = await sweepPendingEvidence(deps, { nowMs: TIMESTAMP + 3_600_000 });
    expect(result.promoted).toBe(1);
    // The takeover: the forge owns the slot and mints, the device PE is demoted.
    expect(claimOwner()).toBe('pe-gitlab');
    expect(row('pe-gitlab').mint_status).toBe('eligible');
    expect(row('pe-daemon').mint_status).toBe('corroborated_duplicate');
    expect(eligibleCount('pe-daemon', 'pe-gitlab')).toBe(1);
    expect(row('pe-gitlab').corroboration_status).toBe('service_grant_attested');

    // Exactly what an intake-time confirmed delivery does to the same device PE.
    await seal(daemonParams('pe-daemon-b', OTHER_COMMIT));
    const intake = await seal(gitlabParams('pe-gitlab-b', true, OTHER_COMMIT));
    expect(intake.mint_status).toBe('eligible');
    expect(row('pe-daemon-b').mint_status).toBe('corroborated_duplicate');
    expect(claimOwner(OTHER_COMMIT)).toBe('pe-gitlab-b');
    // The confirmed taker settles its sealed value with the cross-witness lift, as the intake taker does.
    expect(settleable('pe-gitlab')).toBe(lifted('pe-gitlab'));
    expect(settleable('pe-gitlab-b')).toBe(lifted('pe-gitlab-b'));
    expect(settleable('pe-gitlab')).toBeGreaterThan(BigInt(row('pe-gitlab').economic_snapshot!.recordPointsAtomic));

    // Once: a later pass neither re-promotes nor demotes anything.
    const again = await sweepPendingEvidence(resolverDeps([]).deps, { nowMs: TIMESTAMP + 7_200_000 });
    expect(again.promoted).toBe(0);
    expect(eligibleCount('pe-daemon', 'pe-gitlab')).toBe(1);
  });
});

describe('2b. held first: the held PE neither reserves nor blocks the slot', () => {
  it('RED: the device PE that follows owns the slot and mints; confirmation then takes over once', async () => {
    const held = await seal(gitlabParams('pe-gitlab', false));
    expect(held.mint_status).toBe('pending_evidence');
    expect(claimOwner()).toBeUndefined();

    const daemon = await seal(daemonParams('pe-daemon'));
    expect(daemon.mint_status).toBe('eligible');
    expect(claimOwner()).toBe('pe-daemon');
    // The device witness lifted nothing on a commit nobody confirmed.
    expect(row('pe-gitlab').corroboration_status).toBe('none');

    await recordHeld('pe-gitlab');
    const { deps } = resolverDeps([CONFIRMED]);
    const result = await sweepPendingEvidence(deps, { nowMs: TIMESTAMP + 3_600_000 });
    expect(result.promoted).toBe(1);
    expect(claimOwner()).toBe('pe-gitlab');
    expect(row('pe-gitlab').mint_status).toBe('eligible');
    expect(row('pe-daemon').mint_status).toBe('corroborated_duplicate');
    expect(eligibleCount('pe-daemon', 'pe-gitlab')).toBe(1);
  });

  it('a device PE that registered before the confirmation keeps its mint; the forge corroborates it, mints nothing', async () => {
    await seal(gitlabParams('pe-gitlab', false));
    const daemon = await seal(daemonParams('pe-daemon'));
    expect(daemon.mint_status).toBe('eligible');
    await registerDaemon('pe-daemon');

    await recordHeld('pe-gitlab');
    const { deps } = resolverDeps([CONFIRMED]);
    const result = await sweepPendingEvidence(deps, { nowMs: TIMESTAMP + 3_600_000 });
    expect(result.confirmed_corroborates_incumbent).toBe(1);
    expect(result.promoted).toBe(0);
    expect(claimOwner()).toBe('pe-daemon');
    expect(row('pe-daemon').mint_status).toBe('eligible');
    expect(row('pe-daemon').corroboration_status).toBe('service_grant_attested');
    expect(row('pe-gitlab').mint_status).toBe('pending_evidence');
    expect(eligibleCount('pe-daemon', 'pe-gitlab')).toBe(1);
  });

  it('two held deliveries of one commit: the first confirmed takes the slot, the second is recorded once, non-minting', async () => {
    await seal(gitlabParams('pe-gitlab-1', false));
    await seal(gitlabParams('pe-gitlab-2', false));
    expect(claimOwner()).toBeUndefined();
    await recordHeld('pe-gitlab-1');
    await recordHeld('pe-gitlab-2');
    const { deps } = resolverDeps([CONFIRMED, CONFIRMED]);
    const result = await sweepPendingEvidence(deps, { nowMs: TIMESTAMP + 3_600_000 });
    expect(result.promoted).toBe(1);
    expect(result.confirmed_commit_already_owned).toBe(1);
    expect(eligibleCount('pe-gitlab-1', 'pe-gitlab-2')).toBe(1);
  });
});

describe('4. a metered held forge act keeps its commit origins through the real seal and release', () => {
  const ORIGINS = [
    { hash: 'a'.repeat(64), origin_identifier: 'repo:gitlab.com/group/project', witnessed: false },
    { hash: 'b'.repeat(64), origin_identifier: `commit:${'1'.repeat(40)}`, witnessed: false },
  ];

  /** Seal one relay act through the REAL accrual's meter path; returns the act key the batch commit writes. */
  async function sealMetered(params: RecordPEAccrualParams): Promise<MeterActOutcome> {
    const outcomes: MeterActOutcome[] = [];
    await recordPEAccrual({
      ...params,
      meter: {
        batchHash: `batch_${params.peId}`, deviceId: `relay:${USER}`, clientPeId: `client_${params.peId}`,
        peHash: params.peHash, prevHash: `prev_${params.peId}`, occurrenceAtMs: params.timestamp,
        payeeDb: mockDb as unknown as MeterPayeeDb, freshBatch: true,
        sink: (outcome) => { outcomes.push(outcome); },
      },
    } as RecordPEAccrualParams);
    expect(outcomes).toHaveLength(1);
    return outcomes[0];
  }

  function gitlabMetered(peId: string, confirmed: boolean, commit: string): RecordPEAccrualParams {
    // Exactly what generatePE hands the accrual for this delivery (its commit through accrualCommitSha,
    // the deferral flag forwarded only for an unconfirmed commit).
    return {
      ...gitlabParams(peId, confirmed, commit),
      ...(confirmed ? {} : { commitClaimDeferred: true }),
      inputOrigins: ORIGINS,
    } as RecordPEAccrualParams;
  }

  it('RED: the held act keeps the origins an intake-confirmed act keeps, takes no claim, and is found with them once released', async () => {
    await mockDb.collection('agent_wallets').doc(`w_${USER}`).set({
      id: `w_${USER}`, agent_id: USER, address: `0x${'ab'.repeat(20)}`, status: 'active',
    });

    // The same delivery confirmed on arrival (another commit): the reference key.
    const intake = await sealMetered(gitlabMetered('pe-intake', true, OTHER_COMMIT));
    expect(intake.key!.commit_sha).toBe(OTHER_COMMIT);
    expect(intake.key!.side.commitOrigins).toEqual(ORIGINS);

    // Unconfirmed: held, no commit claim, not indexed by commit, but the origins are kept.
    const held = await sealMetered(gitlabMetered('pe-held', false, COMMIT));
    expect(held.heldReason).toBe('pending_evidence');
    expect(held.key!.commit_sha).toBeNull();
    expect(held.row.commit_sha ?? null).toBeNull();
    expect(claimOwner()).toBeUndefined();
    expect(held.key!.side.commitOrigins).toEqual(intake.key!.side.commitOrigins);

    // The batch commit writes the act key and its held record.
    mockDb.store.set(`${METER_ACT_KEYS_COLLECTION}/pe-held`, { ...held.key! });
    mockDb.store.set(`${METER_HELD_ACTS_COLLECTION}/pe-held`, {
      relay_pe_id: 'pe-held', actor_id: USER, held_reason: 'pending_evidence', key: { ...held.key! }, created_at_ms: TIMESTAMP,
    });
    // Before the release no later witness finds it.
    expect(await findPEsByCommitSha(mockDb as never, COMMIT, 'github')).toEqual([]);

    await recordHeld('pe-held');
    const { deps } = resolverDeps([CONFIRMED]);
    const row = held.row as unknown as HeldPendingEvidenceRow;
    const verdict = await judgePendingEvidenceRow(deps, row, { nowMs: TIMESTAMP + 3_600_000 });
    expect(verdict.outcome).toBe('promoted');
    expect(await applyPendingEvidenceVerdictToHeldAct(mockDb as never, row, verdict, { nowMs: TIMESTAMP + 3_600_000 }, 'sha256:x'))
      .toBe('promoted');

    // Released: claimed, indexed by its commit, and a later witness finds the act and its origins.
    expect(claimOwner()).toBe('pe-held');
    const released = mockDb.store.get(`${METER_ACT_KEYS_COLLECTION}/pe-held`) as { commit_sha: unknown; side: { commitOrigins: unknown } };
    expect(released.commit_sha).toBe(COMMIT);
    expect(released.side.commitOrigins).toEqual(intake.key!.side.commitOrigins);
    expect((await findPEsByCommitSha(mockDb as never, COMMIT, 'github')).map((m) => m.envelopeId)).toEqual(['pe-held']);
    expect(await findCommitOriginsBySha(mockDb as never, COMMIT)).toEqual(ORIGINS);
  });
});
