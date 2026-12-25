/**
 * The pending-evidence resolver's provider-confirmation arm, and its sanctioned
 * promoter (`forge-commit-promotion.ts`).
 *
 * A GitLab or Bitbucket commit PE that the provider did not confirm at intake
 * is held at `pending_evidence`. The resolver asks again each pass; only a
 * successful provider confirmation releases it, at its sealed value, once.
 *
 * Every snapshot is produced by the REAL kernel (`computeRecordSnapshot` over
 * the real materialized policy) and every promoted row's projection is run
 * through the REAL settlement kernel (`computeSettlement`), so "releases the
 * sealed value" is the kernel's answer, not this suite's.
 *
 * RED controls (permanent, named RED):
 *  - a provider-refuted commit is never promoted: its hold ends for good, and a
 *    later pass never asks the provider again;
 *  - an outage and a private repository without a token leave the row held;
 *  - a confirmation record that does not bind to the row (another commit, actor
 *    or type) never promotes and never costs a provider call;
 *  - a held row takes no commit slot; on confirmation it takes a free one, and a
 *    slot another witness owns (and wins) leaves it non-minting, recorded once;
 *  - a GitHub row of the same evidence class refuses by name;
 *  - promotion is exactly once under replay.
 */

import { describe, it, expect, jest } from '@jest/globals';
import { createFakeFirestore, type FakeFirestore } from './__test-helpers__/fake-firestore';
import {
  computeRecordSnapshot,
  computeSettlement,
  hashRecordEconomicSnapshot,
  type RecordCalculationInput,
  type RecordEconomicSnapshot,
} from './policy/monetary-accounting';
import { disclosedRationalFactor } from './policy/monetary-accounting';
import { materializeProposedMonetaryPolicy } from './policy/runtime-monetary-policy';
import {
  PENDING_EVIDENCE_RESOLUTION_COLLECTION,
  applyPendingEvidenceVerdictToHeldAct,
  judgePendingEvidenceRow,
  sweepPendingEvidence,
  type HeldPendingEvidenceRow,
  type PendingEvidenceResolverDeps,
} from './pending-evidence-resolver';
import { prepareCommitMintClaim } from './commit-mint-claim';
import { canonicalMintOnceClaimEvidence, hashMintOnceClaimEvidence } from './mint-once-claim';
import {
  FORGE_COMMIT_CONFIRMATIONS_COLLECTION,
  readForgeCommitConfirmation,
  type ForgeCommitConfirmationRecord,
  type ForgeConfirmation,
} from '../witnesses/forge-commit-confirmation';
import { METER_ACT_KEYS_COLLECTION, METER_HELD_ACTS_COLLECTION } from '../meter/meter-store';
import { CLAIM_LEDGER_COLLECTION, claimKeyOf } from './settlement/durable-settlement-store';
import { actKeyCommitOrigins, actKeyCommitSha } from '../meter/meter-act-key';
import { findCommitOriginsBySha, findPEsByCommitSha } from '../witnesses/pe-lookup';
import type { Firestore } from 'firebase-admin/firestore';

const POLICY = materializeProposedMonetaryPolicy(0);
const NOW = 1_800_000_000_000;
const SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const ACTOR = 'agent_1';
const AGENT_ADDRESS = `0x${'ab'.repeat(20)}`;
const FORGE_TYPES = [
  'service:gitlab_push', 'service:gitlab_mr_merged', 'service:bitbucket_push', 'service:bitbucket_pr_merged',
] as const;

function snapshotFor(overrides: Partial<RecordCalculationInput>): RecordEconomicSnapshot {
  return computeRecordSnapshot(POLICY, {
    peId: 'pe_default',
    economicActorId: ACTOR,
    actionType: 'service:gitlab_push',
    recordedAtMs: NOW - 60_000,
    occurrenceOrdinal: 1,
    dailyOrdinal: 1,
    exactDuplicate: false,
    uniqueArtifact: false,
    attestationTier: 'software',
    linkageState: 'unlinked',
    evidenceState: 'pending',
    canonicalEventId: SHA,
    selfReferencing: false,
    sharedBeneficialOwnership: false,
    pairChurnDetected: false,
    sessionLineageId: null,
    genesisReservation: null,
    beneficiaryAgentShareBps: 10_000,
    operationalDispositionOverride: null,
    ...overrides,
  });
}

function asDb(db: FakeFirestore): Firestore {
  return db as unknown as Firestore;
}

/**
 * A held row exactly as the record path seals it: bound to its commit as its
 * canonical event, but holding NO (actor, commit) slot and naming no commit to
 * the cross-witness lookups (an unconfirmed commit is not a witness yet).
 */
async function seedHeldRow(db: FakeFirestore, peId: string, actionType = 'service:gitlab_push'): Promise<{
  row: HeldPendingEvidenceRow; snapshot: RecordEconomicSnapshot;
}> {
  const snapshot = snapshotFor({ peId, actionType });
  const evidence = canonicalMintOnceClaimEvidence([]);
  const row = {
    peId,
    userId: ACTOR,
    actionType,
    timestamp: snapshot.recordedAtMs,
    mint_status: 'pending_evidence',
    mint_disposition: 'pending_evidence',
    economic_snapshot: snapshot,
    economic_snapshot_hash: hashRecordEconomicSnapshot(snapshot),
    record_points_atomic: snapshot.recordPointsAtomic,
    estimated_pvt_atomic: '0',
    commit_sha: null,
    mint_once_claim_evidence: evidence,
    mint_once_claim_evidence_hash: hashMintOnceClaimEvidence(evidence),
  };
  await db.collection('pe_history').doc(peId).set({ ...row });
  return { row: row as unknown as HeldPendingEvidenceRow, snapshot };
}

async function seedRecord(db: FakeFirestore, peId: string, overrides: Partial<ForgeCommitConfirmationRecord> = {}): Promise<void> {
  const record: ForgeCommitConfirmationRecord = {
    schema_version: 'forge-commit-confirmation/v1',
    pe_id: peId,
    action_type: 'service:gitlab_push',
    provider: 'gitlab',
    installation_id: '100',
    project_path: 'group/project',
    commit_sha: SHA,
    install_user_id: 'owner_wallet',
    economic_actor_id: ACTOR,
    held_reason: 'unavailable',
    created_at_ms: NOW - 60_000,
    delivery_id: 'delivery_1',
    corroboration_owner_id: ACTOR,
    corroboration_state: 'pending',
    sweep_state: null,
    corroboration_check_due_at_ms: null,
    ...overrides,
  };
  await db.collection(FORGE_COMMIT_CONFIRMATIONS_COLLECTION).doc(peId).set({ ...record });
}

function depsWith(db: FakeFirestore, answers: ForgeConfirmation[]): {
  deps: PendingEvidenceResolverDeps; confirm: jest.Mock;
} {
  const queue = [...answers];
  const confirm = jest.fn(async () => {
    const next = queue.shift();
    if (next === undefined) throw new Error('provider asked more often than the test allows');
    return next;
  });
  return {
    confirm,
    deps: {
      db: asDb(db) as unknown as PendingEvidenceResolverDeps['db'],
      verifyChainReceipt: jest.fn(async () => ({ ok: false, reason: 'unused' })) as PendingEvidenceResolverDeps['verifyChainReceipt'],
      resolveActorAddress: jest.fn(async () => null) as PendingEvidenceResolverDeps['resolveActorAddress'],
      forgeCommitConfirmer: {
        read: (peId: string) => readForgeCommitConfirmation(asDb(db), peId),
        confirm: confirm as unknown as (r: ForgeCommitConfirmationRecord) => Promise<ForgeConfirmation>,
      },
    },
  };
}

async function rowOf(db: FakeFirestore, peId: string): Promise<Record<string, unknown>> {
  return ((await db.collection('pe_history').doc(peId).get()).data() ?? {}) as Record<string, unknown>;
}

const CONFIRMED: ForgeConfirmation = { status: 'confirmed', optionalConfirmed: [] };

function settle(snapshot: RecordEconomicSnapshot, projection?: unknown): string {
  return computeSettlement(snapshot, {
    settlementAtMs: NOW,
    verifiedAttestationTier: 'software',
    globalMintRate: disclosedRationalFactor(1n, 1n, 'PVT.effectiveMintRate', 'block:100'),
    authorizedRecordSnapshotHash: hashRecordEconomicSnapshot(snapshot),
    ...(projection === undefined ? {} : { eligibilityProjection: projection as never }),
  }).finalPvtAtomic;
}

describe('the held population is real, and the kernel is what produces it', () => {
  it.each(FORGE_TYPES)('%s without provider confirmation seals pending_evidence in mode (b), bound to its commit', (actionType) => {
    const held = snapshotFor({ actionType });
    expect(held.mintDisposition).toBe('pending_evidence');
    expect(held.recordTimeFactors.evidenceRequirement).toBe('verified_external_service_witness');
    expect(held.recordTimeFactors.evidenceResolutionMode).toBe('projection_with_verified_evidence');
    expect(held.recordTimeFactors.canonicalEventId).toBe(SHA);
    expect(BigInt(held.recordPointsAtomic)).toBeGreaterThan(0n);
    // A held row settles to zero; the same act confirmed at intake is eligible at the same record value.
    expect(settle(held)).toBe('0');
    const confirmed = snapshotFor({ actionType, evidenceState: 'verified' });
    expect(confirmed.mintDisposition).toBe('eligible');
    expect(confirmed.recordPointsAtomic).toBe(held.recordPointsAtomic);
  });
});

describe('a provider confirmation releases the sealed value, once', () => {
  it('confirmed: the sweep promotes the row through the sanctioned promoter, at its sealed value', async () => {
    const db = createFakeFirestore();
    const { snapshot } = await seedHeldRow(db, 'pe_ok');
    await seedRecord(db, 'pe_ok');
    const { deps, confirm } = depsWith(db, [CONFIRMED]);

    const result = await sweepPendingEvidence(deps, { nowMs: NOW });
    expect(result.population).toBeGreaterThan(0);
    expect(result.promoted).toBe(1);
    expect(confirm).toHaveBeenCalledTimes(1);

    const row = await rowOf(db, 'pe_ok');
    expect(row.mint_status).toBe('eligible');
    expect(row.estimated_pvt_atomic).toBe(snapshot.recordPointsAtomic);
    expect(row.economic_snapshot_hash).toBe(hashRecordEconomicSnapshot(snapshot)); // the seal is untouched
    expect(row.provider_confirmation).toBe('confirmed');
    // It took the free commit slot only now, and names its commit from now on.
    const slot = await prepareCommitMintClaim(asDb(db), ACTOR, SHA, 'pe_other', NOW);
    expect(slot.evidence.relation).toBe('duplicate');
    expect(slot.evidence.claim.owner_pe_id).toBe('pe_ok');
    expect(row.commit_sha).toBe(SHA);
    // The kernel accepts the projection, and the release equals what a commit
    // confirmed at intake settles to: the sealed value, nothing more.
    const released = settle(snapshot, row.economic_eligibility_projection);
    expect(BigInt(released)).toBeGreaterThan(0n);
    expect(released).toBe(settle(snapshotFor({ peId: 'pe_ok', evidenceState: 'verified' })));
    expect((await db.collection(PENDING_EVIDENCE_RESOLUTION_COLLECTION).doc('pe_ok').get()).data())
      .toMatchObject({ outcome: 'promoted' });

    // Exactly once: a second sweep neither re-promotes nor asks the provider again.
    const again = await sweepPendingEvidence(deps, { nowMs: NOW + 1 });
    expect(again.promoted).toBe(0);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('an outage leaves the row held; a later successful confirmation releases it', async () => {
    const db = createFakeFirestore();
    await seedHeldRow(db, 'pe_outage');
    await seedRecord(db, 'pe_outage');
    const { deps } = depsWith(db, [{ status: 'unavailable', reason: 'repository_http_503' }, CONFIRMED]);

    const first = await sweepPendingEvidence(deps, { nowMs: NOW });
    expect(first.awaiting_provider_confirmation).toBe(1);
    expect((await rowOf(db, 'pe_outage')).mint_status).toBe('pending_evidence');
    expect((await db.collection(PENDING_EVIDENCE_RESOLUTION_COLLECTION).doc('pe_outage').get()).exists).toBe(false);

    const second = await sweepPendingEvidence(deps, { nowMs: NOW + 3_600_000 });
    expect(second.promoted).toBe(1);
    expect((await rowOf(db, 'pe_outage')).mint_status).toBe('eligible');
  });

  it('RED: a private repository without a token stays held, then releases once the owner gives read access', async () => {
    const db = createFakeFirestore();
    await seedHeldRow(db, 'pe_private');
    await seedRecord(db, 'pe_private', { held_reason: 'access_required' });
    const { deps } = depsWith(db, [
      { status: 'access_required', reason: 'repository_http_404' },
      { status: 'access_required', reason: 'repository_http_404' },
      CONFIRMED,
    ]);
    expect((await sweepPendingEvidence(deps, { nowMs: NOW })).awaiting_provider_read_access).toBe(1);
    expect((await sweepPendingEvidence(deps, { nowMs: NOW + 1 })).awaiting_provider_read_access).toBe(1);
    expect((await rowOf(db, 'pe_private')).mint_status).toBe('pending_evidence');
    expect((await sweepPendingEvidence(deps, { nowMs: NOW + 2 })).promoted).toBe(1);
  });
});

describe('RED: nothing but a provider confirmation releases a held commit', () => {
  it('RED: a provider-refuted commit is never promoted, its hold ends for good, and the provider is never asked again', async () => {
    const db = createFakeFirestore();
    await seedHeldRow(db, 'pe_invented');
    await seedRecord(db, 'pe_invented', { held_reason: 'not_found' });
    const { deps, confirm } = depsWith(db, [{ status: 'not_found', reason: 'commit_not_in_repository' }]);

    const first = await sweepPendingEvidence(deps, { nowMs: NOW });
    expect(first.refused_provider_commit_not_found).toBe(1);
    expect(first.promoted).toBe(0);
    expect((await rowOf(db, 'pe_invented')).mint_status).toBe('pending_evidence');
    expect((await db.collection(PENDING_EVIDENCE_RESOLUTION_COLLECTION).doc('pe_invented').get()).data())
      .toMatchObject({ outcome: 'refused_provider_commit_not_found' });

    // Even a later "confirmed" answer could not promote it: the provider is not asked.
    const later = await sweepPendingEvidence(deps, { nowMs: NOW + 3_600_000 });
    expect(later.already_resolved).toBe(1);
    expect(later.promoted).toBe(0);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect((await rowOf(db, 'pe_invented')).mint_status).toBe('pending_evidence');
  });

  it.each([
    ['another commit', { commit_sha: 'f'.repeat(40) }],
    ['another actor', { economic_actor_id: 'someone_else' }],
    ['another type', { action_type: 'service:gitlab_mr_merged' }],
    ['another provider', { provider: 'bitbucket' as const, action_type: 'service:bitbucket_push' }],
  ])('RED: a confirmation record naming %s never promotes and never asks the provider', async (_label, overrides) => {
    const db = createFakeFirestore();
    const { row } = await seedHeldRow(db, 'pe_unbound');
    await seedRecord(db, 'pe_unbound', overrides);
    const { deps, confirm } = depsWith(db, [CONFIRMED]);
    const verdict = await judgePendingEvidenceRow(deps, row, { nowMs: NOW });
    expect(verdict.outcome).toBe('refused_forge_confirmation_unbound');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('RED: a held row with no confirmation record never promotes', async () => {
    const db = createFakeFirestore();
    const { row } = await seedHeldRow(db, 'pe_norecord');
    const { deps, confirm } = depsWith(db, [CONFIRMED]);
    expect((await judgePendingEvidenceRow(deps, row, { nowMs: NOW })).outcome).toBe('refused_forge_confirmation_unbound');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('RED: a confirmer that is not wired refuses; one that throws refuses — neither promotes', async () => {
    const db = createFakeFirestore();
    const { row } = await seedHeldRow(db, 'pe_wiring');
    await seedRecord(db, 'pe_wiring');
    const { deps } = depsWith(db, []);
    const unwired = { ...deps, forgeCommitConfirmer: undefined };
    expect((await judgePendingEvidenceRow(unwired, row, { nowMs: NOW })).outcome).toBe('refused_verifier_error');
    expect((await judgePendingEvidenceRow(deps, row, { nowMs: NOW })).outcome).toBe('refused_verifier_error');
  });

  it('RED: a confirmed commit another PE already owns (and keeps) never promotes; recorded once, non-minting', async () => {
    const db = createFakeFirestore();
    const snapshot = snapshotFor({ peId: 'pe_late' });
    const theirs = await prepareCommitMintClaim(asDb(db), ACTOR, SHA, 'pe_earlier', NOW - 90_000);
    await db.collection(theirs.claim_collection).doc(theirs.evidence.claim.claim_id).set({ ...theirs.evidence.claim });
    const row = {
      peId: 'pe_late', userId: ACTOR, actionType: 'service:gitlab_push', timestamp: snapshot.recordedAtMs,
      mint_status: 'pending_evidence', economic_snapshot: snapshot,
      economic_snapshot_hash: hashRecordEconomicSnapshot(snapshot),
    };
    await db.collection('pe_history').doc('pe_late').set({ ...row });
    await seedRecord(db, 'pe_late');
    const { deps } = depsWith(db, [CONFIRMED, CONFIRMED]);
    const verdict = await judgePendingEvidenceRow(deps, row as unknown as HeldPendingEvidenceRow, { nowMs: NOW });
    expect(verdict.outcome).toBe('confirmed_commit_already_owned');
    expect(verdict.reason).toBe('canonical_event_minted_by_pe_earlier');
    const result = await sweepPendingEvidence(deps, { nowMs: NOW });
    expect(result.confirmed_commit_already_owned).toBe(1);
    expect(result.promoted).toBe(0);
    expect((await rowOf(db, 'pe_late')).mint_status).toBe('pending_evidence');
    expect((await db.collection(PENDING_EVIDENCE_RESOLUTION_COLLECTION).doc('pe_late').get()).data())
      .toMatchObject({ outcome: 'confirmed_commit_already_owned' });
  });

  it('RED: a GitHub row of the same evidence class refuses by name — the forge arm confirms only GitLab and Bitbucket', async () => {
    const db = createFakeFirestore();
    const snapshot = snapshotFor({ peId: 'pe_gh', actionType: 'service:github_commit' });
    expect(snapshot.mintDisposition).toBe('pending_evidence');
    const row = {
      peId: 'pe_gh', userId: ACTOR, actionType: 'service:github_commit', timestamp: snapshot.recordedAtMs,
      mint_status: 'pending_evidence', economic_snapshot: snapshot,
      economic_snapshot_hash: hashRecordEconomicSnapshot(snapshot),
    } as unknown as HeldPendingEvidenceRow;
    const { deps, confirm } = depsWith(db, [CONFIRMED]);
    const verdict = await judgePendingEvidenceRow(deps, row, { nowMs: NOW });
    expect(verdict.outcome).toBe('refused_no_verifier_for_class');
    expect(verdict.reason).toMatch(/^no_verifier_external_service_record_time_only/);
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('a METERED held act promotes through the same promoter', () => {
  it('confirmed: takes the free commit slot, removes the hold, records once', async () => {
    const db = createFakeFirestore();
    await db.collection('agent_wallets').doc(`w_${ACTOR}`).set({
      id: `w_${ACTOR}`, agent_id: ACTOR, address: AGENT_ADDRESS, status: 'active',
    });
    const { row } = await seedHeldRow(db, 'pe_meter');
    const live = await rowOf(db, 'pe_meter');
    await db.collection('pe_history').doc('pe_meter').delete();
    const key = {
      schema: 'provian.meter-act-key.v1', relay_pe_id: 'pe_meter', client_pe_id: 'client_pe_meter',
      pe_hash: 'b'.repeat(64), prev_hash: 'a'.repeat(64), device_id: `relay:${ACTOR}`, batch_hash: 'c'.repeat(64),
      actor_id: ACTOR, timestamp: row.timestamp, action_type: row.actionType, row: { ...live, peHash: 'e'.repeat(64),
        inputSummary: null, outputSummary: null },
      legs: null, unit: 'none', held_reason: 'pending_evidence',
      side: { statsBump: null, delegation: null, corroborateIncumbentPeId: null, outputDigestsIndexed: false, effect: {} },
      created_at_ms: 1, expire_at: null,
    };
    db.store.set(`${METER_HELD_ACTS_COLLECTION}/pe_meter`, { relay_pe_id: 'pe_meter', held_reason: 'pending_evidence', key, created_at_ms: 1 });
    db.store.set(`${METER_ACT_KEYS_COLLECTION}/pe_meter`, { ...key });
    await seedRecord(db, 'pe_meter');
    const { deps } = depsWith(db, [CONFIRMED]);

    const verdict = await judgePendingEvidenceRow(deps, row, { nowMs: NOW });
    expect(verdict.outcome).toBe('promoted');
    const outcome = await applyPendingEvidenceVerdictToHeldAct(asDb(db), row, verdict, { nowMs: NOW }, 'sha256:x');
    expect(outcome).toBe('promoted');
    expect(db.store.get(`${METER_HELD_ACTS_COLLECTION}/pe_meter`)).toBeUndefined();
    const promoted = db.store.get(`${METER_ACT_KEYS_COLLECTION}/pe_meter`) as { row: Record<string, unknown> };
    expect(promoted.row).toMatchObject({ mint_status: 'eligible', estimated_pvt_atomic: row.economic_snapshot!.recordPointsAtomic });
    expect(promoted.row.economic_snapshot_hash).toBe(row.economic_snapshot_hash);

    const replay = await applyPendingEvidenceVerdictToHeldAct(asDb(db), row, verdict, { nowMs: NOW + 1 }, 'sha256:x');
    expect(replay).toBe('already_resolved');
  });
});

const HELD_ORIGINS = [{ hash: 'f'.repeat(64), origin_identifier: 'repo:gitlab.com/group/project', witnessed: false }];

/** A metered held act exactly as the meter keeps one (held record + act key), from a seeded row. */
async function seedHeldAct(db: FakeFirestore, peId: string): Promise<HeldPendingEvidenceRow> {
  await db.collection('agent_wallets').doc(`w_${ACTOR}`).set({
    id: `w_${ACTOR}`, agent_id: ACTOR, address: AGENT_ADDRESS, status: 'active',
  });
  const { row } = await seedHeldRow(db, peId);
  const live = await rowOf(db, peId);
  await db.collection('pe_history').doc(peId).delete();
  const key = {
    schema: 'provian.meter-act-key.v1', relay_pe_id: peId, client_pe_id: `client_${peId}`,
    pe_hash: 'b'.repeat(64), prev_hash: 'a'.repeat(64), device_id: `relay:${ACTOR}`, batch_hash: 'c'.repeat(64),
    actor_id: ACTOR, timestamp: row.timestamp, action_type: row.actionType, row: { ...live, peHash: 'e'.repeat(64),
      inputSummary: null, outputSummary: null },
    legs: null, unit: 'none', held_reason: 'pending_evidence',
    side: {
      statsBump: null, delegation: null, corroborateIncumbentPeId: null, outputDigestsIndexed: false, effect: {},
      // What the seal keeps for an unconfirmed forge commit (sealed without its commit).
      commitOrigins: actKeyCommitOrigins(null, true, HELD_ORIGINS),
    },
    commit_sha: actKeyCommitSha(live),
    created_at_ms: 1, expire_at: null,
  };
  db.store.set(`${METER_HELD_ACTS_COLLECTION}/${peId}`, { relay_pe_id: peId, held_reason: 'pending_evidence', key, created_at_ms: 1 });
  db.store.set(`${METER_ACT_KEYS_COLLECTION}/${peId}`, { ...key });
  return row;
}

/** An eligible device witness (compute base) of the same commit, owning the commit slot. */
async function seedDeviceIncumbent(db: FakeFirestore, peId: string): Promise<void> {
  const snapshot = snapshotFor({ peId, actionType: 'coding_session', evidenceState: 'verified' });
  expect(snapshot.mintDisposition).toBe('eligible');
  expect(snapshot.recordTimeFactors.baseActionWeightBps)
    .toBeLessThan(snapshotFor({ peId: 'x' }).recordTimeFactors.baseActionWeightBps);
  const claim = await prepareCommitMintClaim(asDb(db), ACTOR, SHA, peId, NOW - 120_000);
  await db.collection(claim.claim_collection).doc(claim.evidence.claim.claim_id).set({ ...claim.evidence.claim });
  const evidence = canonicalMintOnceClaimEvidence([claim.evidence]);
  await db.collection('pe_history').doc(peId).set({
    peId, userId: ACTOR, actionType: 'coding_session', timestamp: NOW - 120_000,
    mint_status: 'eligible', mint_disposition: 'eligible', economic_snapshot: snapshot,
    economic_snapshot_hash: hashRecordEconomicSnapshot(snapshot), record_points_atomic: snapshot.recordPointsAtomic,
    estimated_pvt_atomic: snapshot.recordPointsAtomic, commit_sha: SHA, corroboration_status: 'none',
    mint_once_claim_evidence: evidence, mint_once_claim_evidence_hash: hashMintOnceClaimEvidence(evidence),
  });
}

describe('a confirmed commit resolves the slot as an intake-time confirmed delivery would (metered held act)', () => {
  it('RED: takeover of an eligible, unregistered device incumbent: slot re-owned, incumbent demoted, lift carried', async () => {
    const db = createFakeFirestore();
    await seedDeviceIncumbent(db, 'pe_device');
    const row = await seedHeldAct(db, 'pe_meter');
    await seedRecord(db, 'pe_meter');
    const { deps } = depsWith(db, [CONFIRMED]);

    const verdict = await judgePendingEvidenceRow(deps, row, { nowMs: NOW });
    expect(verdict.outcome).toBe('promoted');
    expect(verdict.forgePromotion?.claim.commit_takeover?.incumbent_pe_id).toBe('pe_device');
    expect(await applyPendingEvidenceVerdictToHeldAct(asDb(db), row, verdict, { nowMs: NOW }, 'sha256:x')).toBe('promoted');

    const slot = await prepareCommitMintClaim(asDb(db), ACTOR, SHA, 'pe_probe', NOW);
    expect(slot.evidence.claim.owner_pe_id).toBe('pe_meter');
    expect((await rowOf(db, 'pe_device')).mint_status).toBe('corroborated_duplicate');
    const promoted = db.store.get(`${METER_ACT_KEYS_COLLECTION}/pe_meter`) as { row: Record<string, unknown> };
    expect(promoted.row).toMatchObject({
      mint_status: 'eligible', commit_sha: SHA,
      corroboration_status: 'service_grant_attested', corroboration_source: 'pe_device',
      corroboration_received_at: row.timestamp,
    });
    expect(promoted.row.economic_snapshot_hash).toBe(row.economic_snapshot_hash);
  });

  it('RED: an incumbent held for its payee leaves its hold when it is taken over, so the payee retry cannot pay it too', async () => {
    const db = createFakeFirestore();
    await seedDeviceIncumbent(db, 'pe_device');
    const live = await rowOf(db, 'pe_device');
    await db.collection('pe_history').doc('pe_device').delete();
    const held = 'payee_payee_wallet_unusable';
    const key = {
      schema: 'provian.meter-act-key.v1', relay_pe_id: 'pe_device', client_pe_id: 'client_device', pe_hash: 'b'.repeat(64),
      prev_hash: 'a'.repeat(64), device_id: 'dev_1', batch_hash: 'd'.repeat(64), actor_id: ACTOR, timestamp: live.timestamp,
      action_type: 'coding_session', row: live, legs: null, unit: 'none', held_reason: held, commit_sha: SHA,
      side: { statsBump: null, delegation: null, corroborateIncumbentPeId: null, outputDigestsIndexed: false, effect: {} },
      created_at_ms: 1, expire_at: null,
    };
    db.store.set(`${METER_HELD_ACTS_COLLECTION}/pe_device`, { relay_pe_id: 'pe_device', held_reason: held, key, created_at_ms: 1 });
    db.store.set(`${METER_ACT_KEYS_COLLECTION}/pe_device`, { ...key });
    const row = await seedHeldAct(db, 'pe_meter');
    await seedRecord(db, 'pe_meter');
    const { deps } = depsWith(db, [CONFIRMED]);

    const verdict = await judgePendingEvidenceRow(deps, row, { nowMs: NOW });
    expect(verdict.forgePromotion?.claim.commit_takeover?.incumbent_pe_id).toBe('pe_device');
    expect(await applyPendingEvidenceVerdictToHeldAct(asDb(db), row, verdict, { nowMs: NOW }, 'sha256:x')).toBe('promoted');
    expect(db.store.get(`${METER_ACT_KEYS_COLLECTION}/pe_device`)).toMatchObject({ held_reason: null, row: { mint_status: 'corroborated_duplicate' } });
    expect(db.store.get(`${METER_HELD_ACTS_COLLECTION}/pe_device`)).toBeUndefined();
  });

  it('a takeover whose release did not land is resumed with the same corroboration', async () => {
    const db = createFakeFirestore();
    const row = await seedHeldAct(db, 'pe_meter');
    // The first transaction committed: the slot is this act's, the incumbent demoted, the record remembers.
    const own = await prepareCommitMintClaim(asDb(db), ACTOR, SHA, 'pe_meter', NOW - 1);
    await db.collection(own.claim_collection).doc(own.evidence.claim.claim_id).set({ ...own.evidence.claim });
    await seedRecord(db, 'pe_meter', { took_over_pe_id: 'pe_device', took_over_received_at_ms: NOW - 5 });
    const { deps } = depsWith(db, [CONFIRMED]);
    const verdict = await judgePendingEvidenceRow(deps, row, { nowMs: NOW });
    expect(verdict.forgePromotion?.resumedTakeover).toEqual({ incumbentPeId: 'pe_device', receivedAtMs: NOW - 5 });
    expect(await applyPendingEvidenceVerdictToHeldAct(asDb(db), row, verdict, { nowMs: NOW }, 'sha256:x')).toBe('promoted');
    const promoted = db.store.get(`${METER_ACT_KEYS_COLLECTION}/pe_meter`) as { row: Record<string, unknown> };
    expect(promoted.row).toMatchObject({ mint_status: 'eligible', corroboration_source: 'pe_device', corroboration_received_at: NOW - 5 });
  });

  it('RED: a device incumbent that registered keeps the slot; the act corroborates it and stays non-minting, once', async () => {
    const db = createFakeFirestore();
    await seedDeviceIncumbent(db, 'pe_device');
    await db.collection(CLAIM_LEDGER_COLLECTION).doc(claimKeyOf('pe_device', 'sole')).set({ registered: true });
    const row = await seedHeldAct(db, 'pe_meter');
    await seedRecord(db, 'pe_meter');
    const { deps } = depsWith(db, [CONFIRMED]);
    const verdict = await judgePendingEvidenceRow(deps, row, { nowMs: NOW });
    expect(verdict.outcome).toBe('confirmed_corroborates_incumbent');
    expect(await applyPendingEvidenceVerdictToHeldAct(asDb(db), row, verdict, { nowMs: NOW }, 'sha256:x'))
      .toBe('confirmed_corroborates_incumbent');
    expect((await rowOf(db, 'pe_device')).mint_status).toBe('eligible');
    expect((await rowOf(db, 'pe_device')).corroboration_status).toBe('service_grant_attested');
    expect(db.store.get(`${METER_HELD_ACTS_COLLECTION}/pe_meter`)).toBeDefined();
    expect(await applyPendingEvidenceVerdictToHeldAct(asDb(db), row, verdict, { nowMs: NOW + 1 }, 'sha256:x'))
      .toBe('already_resolved');
  });
});

describe('a confirmed commit always sends its corroboration signal', () => {
  it('RED: the signal is recorded as due before the outcome is applied, sent after; never for an unconfirmed commit', async () => {
    const db = createFakeFirestore();
    await seedHeldRow(db, 'pe_sig');
    await seedRecord(db, 'pe_sig');
    await seedHeldRow(db, 'pe_nosig');
    await seedRecord(db, 'pe_nosig');
    const order: string[] = [];
    const answers: Record<string, ForgeConfirmation> = {
      pe_sig: CONFIRMED,
      pe_nosig: { status: 'access_required', reason: 'repository_http_404' },
    };
    const { deps } = depsWith(db, []);
    const wired: PendingEvidenceResolverDeps = {
      ...deps,
      forgeCommitConfirmer: {
        read: deps.forgeCommitConfirmer!.read,
        confirm: async (record) => answers[record.pe_id as string],
        markSignalPending: async (record) => {
          order.push(`mark:${record.pe_id}:${(await rowOf(db, record.pe_id as string)).mint_status}`);
        },
        emitCorroborations: async (record) => {
          order.push(`emit:${record.pe_id}:${(await rowOf(db, record.pe_id as string)).mint_status}`);
        },
      },
    };
    const result = await sweepPendingEvidence(wired, { nowMs: NOW });
    expect(result.promoted).toBe(1);
    expect(result.awaiting_provider_read_access).toBe(1);
    expect(order).toEqual(['mark:pe_sig:pending_evidence', 'emit:pe_sig:eligible']);
  });
});

describe('a released forge act is found by later witnesses exactly as an intake-confirmed one', () => {
  it('RED: the act key indexes the confirmed commit and keeps its origins; a later witness lookup finds both', async () => {
    const db = createFakeFirestore();
    const row = await seedHeldAct(db, 'pe_meter');
    const heldKey = db.store.get(`${METER_ACT_KEYS_COLLECTION}/pe_meter`) as Record<string, unknown>;
    expect(heldKey.commit_sha).toBeNull(); // held: not findable by commit
    await seedRecord(db, 'pe_meter');
    const { deps } = depsWith(db, [CONFIRMED]);
    const verdict = await judgePendingEvidenceRow(deps, row, { nowMs: NOW });
    expect(await applyPendingEvidenceVerdictToHeldAct(asDb(db), row, verdict, { nowMs: NOW }, 'sha256:x')).toBe('promoted');

    const key = db.store.get(`${METER_ACT_KEYS_COLLECTION}/pe_meter`) as {
      commit_sha?: unknown; row: Record<string, unknown>; side: { commitOrigins?: unknown };
    };
    // What a key sealed with its commit carries: the indexed commit equal to the row's, and the origins.
    expect(key.row.commit_sha).toBe(SHA);
    expect(key.commit_sha).toBe(SHA);
    expect(key.commit_sha).toBe(actKeyCommitSha({ commit_sha: SHA }));
    expect(key.side.commitOrigins).toEqual(actKeyCommitOrigins(SHA, undefined, HELD_ORIGINS));

    // Only the indexed field finds an act: a later GitHub delivery of the same commit still finds
    // this one, and its origins.
    const found = await findPEsByCommitSha(asDb(db), SHA, 'github');
    expect(found.map((m) => m.envelopeId)).toEqual(['pe_meter']);
    expect(found[0]).toMatchObject({ userId: ACTOR, hash: 'b'.repeat(64) });
    expect(await findCommitOriginsBySha(asDb(db), SHA)).toEqual(HELD_ORIGINS);
  });

  it('an unconfirmed forge commit keeps its origins at seal; an act with no commit keeps none', () => {
    expect(actKeyCommitOrigins(null, true, HELD_ORIGINS)).toEqual(HELD_ORIGINS);
    expect(actKeyCommitOrigins(SHA, undefined, HELD_ORIGINS)).toEqual(HELD_ORIGINS);
    expect(actKeyCommitOrigins(null, undefined, HELD_ORIGINS)).toBeNull();
    expect(actKeyCommitSha({ commit_sha: null })).toBeNull();
  });
});
