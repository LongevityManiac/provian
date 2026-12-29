import { firstGitHubConfirmation } from '../witnesses/github-commit-receipt';
import { createIndexedMeterClaim } from './pending-claim-index';
import { FieldValue } from 'firebase-admin/firestore';
import { accrualEndedAt } from '../pvt/accrual-end-line';
import { privateRetentionCollection } from '../provenance/private-retention';
/**
 * PE METER — a corroboration landing on a metered act.
 *
 * Today's rule, unchanged: a recognized third-party corroboration inside the act's horizon
 * (30 days post-cut-line) lifts the act's attestation tier, and the lift is paid as an ADDITIVE
 * top-up — one per act leg, ever, never a rewind of the act's own claim. On the meter there is
 * no `pe_history` row for a settlement run to re-read, so the top-up is computed here, at the
 * moment the corroboration lands, from the act key (the act's sealed row + its frozen legs), and
 * written as a pending claim. First observation wins: a repeat cannot move the instant.
 */

import type { Firestore, Transaction } from 'firebase-admin/firestore';
import type { PEHistoryDocument } from '../../pe-history';
import { corroborationLiftedRecordPointsAtomic } from '../pvt/policy/economic-projection';
import { EconomicAggregateWriter, type AggregateMutationDb, type AggregateTxnLike } from '../pvt/policy/economic-aggregate';
import { attestationEnhancementWindowMsFor } from '../pvt/policy/monetary-accounting';
import { topupDeltasFor } from '../pvt/settlement/attestation-topup-inlet-source';
import {
  ACTOR_METER_DAY_LIFETIME_MS,
  ACTOR_METER_TOTALS_COLLECTION,
  coerceActorMeterTotals,
  isCorroborationStatus,
  PARTICIPATION_CORROBORATED_STATUSES,
  stageActorDayIncrement,
  utcDay,
} from './actor-meter-totals';
import { buildPendingClaim, meterTopupClaimId, meterTopupClaimKey, type MeterActLeg } from './meter-claims';
import { METER_ACT_KEYS_COLLECTION, METER_DEMOTED_ACT_STATUSES, METER_PENDING_CLAIMS_COLLECTION, type MeterPendingClaim } from './meter-store';
import type { MeterActKeyDoc } from './meter-act-key';
import { actKeyIdentity } from './meter-act-key';

const RECOGNIZED = new Set(['on_chain_verified', 'merchant_confirmed', 'peer_verified', 'service_grant_attested']);

/** Use the same frozen split whether the evidence arrives before or after the legs exist.
 * The observation time decides eligibility. A later payee retry cannot extend the window. */
export function meterCorroborationClaims(
  key: MeterActKeyDoc, row: Record<string, unknown>, legs: readonly MeterActLeg[], createdAtMs: number,
): MeterPendingClaim[] {
  const recorded = row.timestamp;
  const observed = row.corroboration_received_at;
  if (!RECOGNIZED.has(String(row.corroboration_status)) || !legs.length
    || METER_DEMOTED_ACT_STATUSES.has(String(row.mint_status)) || row.mint_disposition !== 'eligible'
    || typeof recorded !== 'number' || !Number.isSafeInteger(recorded)
    || typeof observed !== 'number' || !Number.isSafeInteger(observed) || observed < recorded
    || observed >= recorded + attestationEnhancementWindowMsFor(recorded) || accrualEndedAt(observed)) return [];
  const deltas = topupDeltasFor(
    BigInt(corroborationLiftedRecordPointsAtomic(row as unknown as PEHistoryDocument) || '0'),
    legs.map(l => ({ leg: l.leg, pointsAtomic: BigInt(l.points_atomic) })),
  );
  const identity = actKeyIdentity(key);
  return deltas.map(d => {
    const leg = legs.find(l => l.leg === d.leg)!;
    return buildPendingClaim({
      claim_key: meterTopupClaimKey(key.relay_pe_id, d.leg),
      unit: 'topup',
      batch_hash: key.batch_hash,
      device_id: key.device_id,
      actor_id: key.actor_id,
      leg: d.leg,
      contributor: leg.contributor,
      beneficiary_class: leg.beneficiary_class,
      record_points_atomic: d.deltaAtomic.toString(),
      acts: [{ relay_pe_id: key.relay_pe_id, points_atomic: d.deltaAtomic.toString() }],
      claim_id: meterTopupClaimId(identity, d.leg),
      act_identity: identity,
      created_at_ms: createdAtMs,
      ready_at_ms: 0,
    });
  });
}

interface Observation {
  readonly incumbentPeId: string;
  readonly corroboratingPeId: string;
  readonly nowMs: number;
  readonly status: string;
  readonly source?: string;
  readonly githubTarget?: { actor: string; sha: string; hash: string };
}

/** Read before any writes. The caller combines actor totals and economic changes
 * with its own batch. Null means there is no meter key (legacy history). */
export async function prepareMeterCorroboration(
  db: Firestore, txn: Transaction, input: Observation, aggregateWriter: EconomicAggregateWriter,
): Promise<{ countFor: string | null; write: () => number } | null> {
  let source = input.source ?? input.corroboratingPeId;
  const noop = { countFor: null, write: () => 0 };
  if (!RECOGNIZED.has(input.status)) return noop;
  const ref = privateRetentionCollection(db, METER_ACT_KEYS_COLLECTION).doc(input.incumbentPeId);
  const snap = await txn.get(ref);
  if (!snap.exists) return null;
  const key = snap.data() as MeterActKeyDoc;
  const row = key.row as Record<string, unknown>;
  if (input.githubTarget) {
    const target = input.githubTarget;
    if (key.pe_hash !== target.hash || key.actor_id !== target.actor || key.commit_sha !== target.sha) return noop;
    const proof = await firstGitHubConfirmation(db, txn, key);
    if (!proof) return noop;
    input = {...input, nowMs: proof.at};
    source = 'github:' + proof.source;
  }
  // First observation wins.
  if (RECOGNIZED.has(String(row.corroboration_status ?? ''))) return noop;
  const recordedAt = typeof row.timestamp === 'number' ? row.timestamp : NaN;
  const corroborated = {
    ...row,
    corroboration_status: input.status,
    corroboration_source: source,
    corroboration_received_at: input.nowMs,
  };
  const legs: readonly MeterActLeg[] = Array.isArray(key.legs) ? key.legs : [];
  const claims = meterCorroborationClaims(key, corroborated, legs, input.nowMs);
  const refs = claims.map(c => db.collection(METER_PENDING_CLAIMS_COLLECTION).doc(c.claim_key));
  const existing = await Promise.all(refs.map((r) => txn.get(r)));
  const batchRef = key.pending_retention_v1 ? db.collection('meter_batches_v1').doc(key.batch_hash) : null;
  const batch = batchRef ? (await txn.get(batchRef)).data() : null;
  const createsPending = claims.some((_, i) => !existing[i].exists);
  // The actor's running corroboration totals (`actor-meter-totals.ts`): this is the first
  // recognized corroboration on the act (the guard above), so it is counted exactly once here.
  // An act sealed already carrying a non-`none` status was counted by its batch commit.
  const countsLifetime = !isCorroborationStatus(row.corroboration_status);
  await aggregateWriter.load(EconomicAggregateWriter.identitiesOf(row));
  const write = (): number => {
    if (createsPending && batchRef && batch?.per_batch_pricing === true) txn.update(batchRef, { settlement_complete: false, expire_at: null,
      ...(Array.isArray(batch.topup_claim_keys) ? { topup_claim_keys: FieldValue.arrayUnion(...refs.filter((_, i) => !existing[i].exists).map(ref => ref.id)) } : {}),
    });
    txn.update(ref, {
      ...(createsPending && key.pending_retention_v1 ? { expire_at: null } : {}),
      'row.corroboration_status': input.status,
      'row.corroboration_source': source,
      'row.corroboration_received_at': input.nowMs,
    });
    aggregateWriter.applyMutation(row as unknown as PEHistoryDocument, corroborated as unknown as PEHistoryDocument);
    // The participation summary's corroboration rate counts the act on its own day.
    if (PARTICIPATION_CORROBORATED_STATUSES.has(input.status) && Number.isFinite(recordedAt)
      && input.nowMs - recordedAt < ACTOR_METER_DAY_LIFETIME_MS) {
      stageActorDayIncrement(txn, db, {
        actorId: key.actor_id, day: utcDay(recordedAt), agentActions: 0, corroborated: 1,
      });
    }
    let written = 0;
    claims.forEach((claim, i) => {
      if (existing[i].exists) return;
      createIndexedMeterClaim(db, txn, refs[i], claim);
      written += 1;
    });
    return written;
  };
  return { countFor: countsLifetime ? key.actor_id : null, write };
}

export async function recordMeterIncumbentCorroboration(
  db: Firestore,
  input: Observation,
): Promise<{ readonly topups: number }> {
  if (!RECOGNIZED.has(input.status)) return { topups: 0 };
  return db.runTransaction(async txn => {
    const writer = new EconomicAggregateWriter(db as unknown as AggregateMutationDb, txn as unknown as AggregateTxnLike, input.nowMs);
    const plan = await prepareMeterCorroboration(db, txn, input, writer);
    if (!plan) return { topups: 0 };
    if (plan.countFor !== null) {
      const ref = db.collection(ACTOR_METER_TOTALS_COLLECTION).doc(plan.countFor);
      const snap = await txn.get(ref);
      const prior = coerceActorMeterTotals(ref.id, snap.exists ? snap.data() : null);
      txn.set(ref, { ...prior, corroborated: prior.corroborated + 1, updated_at_ms: input.nowMs });
    }
    const topups = plan.write();
    writer.commit();
    return { topups };
  });
}
