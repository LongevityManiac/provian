/**
 * THE SANCTIONED PROMOTER for provider-confirmed forge commits: the one module
 * that flips a held GitLab or Bitbucket commit PE (`service:gitlab_push`,
 * `service:gitlab_mr_merged`, `service:bitbucket_push`,
 * `service:bitbucket_pr_merged`) out of `pending_evidence` to `eligible`.
 *
 * ── WHY IT EXISTS ────────────────────────────────────────────────────────────
 * A GitLab or Bitbucket delivery is authenticated by a secret the registrant
 * holds, so the delivery is the registrant's own claim. The rule: such a push
 * or merge mints only after the relay confirms, through the provider's own API,
 * that the commit exists in the repository the PE names. A commit confirmed at
 * intake mints at once; one that is not (a private repository the relay cannot
 * read yet, an outage) records held. The bound verifier is the pending-evidence
 * resolver's forge arm (`pending-evidence-resolver.ts`), which reads the held
 * PE's confirmation record and asks the provider through
 * `core/witnesses/forge-commit-confirmation.ts`; this module runs ONLY on its
 * `promoted` verdict. There is no other caller and no operator path.
 *
 * FC-013 forbids the sweep itself from writing a disposition; FC-014 admits a
 * promoter only when it is named in `SANCTIONED_PENDING_EVIDENCE_PROMOTERS`.
 * This module is that name for the provider-confirmed forge commit.
 *
 * ── THE COMMIT SLOT ──────────────────────────────────────────────────────────
 * An unconfirmed forge commit is not a witness yet: the held row took, reserved
 * and blocked no (economic actor, commit) mint-once slot, and it never
 * corroborated or demoted another PE. On confirmation the resolver resolves the
 * slot exactly as an intake-time confirmed delivery would have, with the real
 * cross-witness rules (`commit-takeover.ts`):
 * - the slot is free (or this row's own) → plain promotion, taking the slot;
 * - another PE holds it and this witness out-weighs it while it is still
 *   eligible and unregistered → TAKEOVER: this row takes the slot and mints,
 *   the incumbent is demoted (its meter claims trimmed or voided), and this row
 *   carries the cross-witness corroboration, as a taker sealed at intake does;
 * - another PE holds it and wins (a lower-base witness, or one too late to take
 *   the slot) → this row stays non-minting and corroborates the incumbent
 *   (`applyForgeCommitIncumbentCorroboration`);
 * - otherwise the commit already minted through another witness.
 *
 * ── WHAT ONE PROMOTION COMMITS ───────────────────────────────────────────────
 * 1. re-reads the held row: still `pending_evidence`, sealed snapshot hash
 * unmoved (a moved row is refused, nothing written);
 * 2. holds the `commit` mint-once slot for (economic actor, commit): a plain
 * owner plan through the same crash-safe `inspectPreparedMintOnceClaimInTransaction`
 * every record-time claim uses, a takeover plan through
 * `inspectPreparedCommitTakeoverInTransaction` (claim still the incumbent's,
 * incumbent still eligible, no settlement leg registered). A slot that moved is
 * refused by name (`refused_canonical_event_already_minted`) and re-judged;
 * 3. records the owner evidence on the row when it is not already there, and
 * the row's commit, so later witnesses find it as they find an intake-confirmed one;
 * 4. flips the MUTABLE disposition fields to eligible beside an immutable
 * `economic_eligibility_projection` the kernel validates on every settlement
 * read (`pending_evidence -> eligible` in mode (b), one `evidence` item
 * naming the commit, the canonical event the row sealed);
 * 5. applies the aggregate delta of the status flip in the same transaction.
 * The sealed `economic_snapshot` is never touched: the row releases at exactly
 * the value it sealed with. Provider confirmation is evidence, not a
 * corroboration; only a takeover stamps the cross-witness corroboration, which
 * the second witness of the commit supplies.
 */

import type admin from 'firebase-admin';
import { privateRetentionCollection } from '../provenance/private-retention';
import type { EligibilityProjection } from './policy/monetary-accounting';
import {
  MintOnceClaimRaceError,
  applyMintOnceClaimDecision,
  canonicalMintOnceClaimEvidence,
  hashMintOnceClaimEvidence,
  inspectPreparedMintOnceClaimInTransaction,
  type MintOnceClaimEvidence,
  type PreparedMintOnceClaim,
} from './mint-once-claim';
import type { PEHistoryDocument } from '../../pe-history';
import { EconomicAggregateWriter } from './policy/economic-aggregate';
import stableStringify from 'json-stable-stringify';
import type { HeldActDoc } from '../meter/held-acts';
import { METER_HELD_ACTS_COLLECTION } from '../meter/meter-store';
import { prepareMeterIncumbentDemotion } from '../meter/demote-meter-incumbents';
import { readActRow } from '../meter/act-row-store';
import {
  COMMIT_CROSS_WITNESS_CORROBORATION_STATUS,
  applyCommitTakeoverDecision,
  demotedIncumbentRow,
  inspectPreparedCommitTakeoverInTransaction,
  recordIncumbentCommitCorroboration,
  type CommitTakeoverDecision,
} from './commit-takeover';
import { FORGE_COMMIT_CONFIRMATIONS_COLLECTION } from '../witnesses/forge-commit-confirmation';

/** The `mint_status` the settlement inlet selects on. */
const RELAY_STATUS_READY = 'eligible';
/** The held state this promotion leaves. */
const HELD_STATUS = 'pending_evidence';

/** What the verifier established; the promotion commits exactly this. */
export interface ForgeCommitPromotionFacts {
  readonly provider: 'gitlab' | 'bitbucket';
  /** The commit, exactly as the row sealed it as its canonical event. */
  readonly commitSha: string;
  /** When the provider answered. */
  readonly confirmedAtMs: number;
  /**
   * The prepared `commit` mint-once claim for (economic actor, commit), relation
   * `owner`: a plain owner plan, or a takeover plan (`commit_takeover`) that
   * re-owns an incumbent's claim and demotes it.
   */
  readonly claim: PreparedMintOnceClaim;
  /**
   * A held act's takeover whose first transaction (slot taken, incumbent demoted)
   * committed but whose release did not: the slot is already this row's, and the
   * release carries the cross-witness corroboration the takeover earned.
   */
  readonly resumedTakeover?: TakeoverCorroboration | null;
}

/** The cross-witness corroboration a takeover stamps on the taker (as an intake-time taker carries it). */
export interface TakeoverCorroboration {
  readonly incumbentPeId: string;
  /** When both witnesses of the commit existed: the later of the two record times. */
  readonly receivedAtMs: number;
}

export type ForgeCommitPromotionOutcome =
  | 'promoted'
  | 'refused_not_pending'
  | 'refused_snapshot_unbound'
  | 'refused_canonical_event_already_minted';

export interface ForgeCommitPromotionInput {
  readonly peId: string;
  readonly economicSnapshotHash: string | null;
  /** The sealed record points — written verbatim, never recomputed. */
  readonly recordPointsAtomic: string;
  readonly facts: ForgeCommitPromotionFacts;
  readonly projection: EligibilityProjection;
  readonly nowMs: number;
}

function legacyDisplayPvt(atomic: string): number {
  return Number(BigInt(atomic)) / 1e18;
}

function promotionPreconditionRefusal(
  before: Record<string, unknown>,
  input: ForgeCommitPromotionInput,
): 'refused_not_pending' | 'refused_snapshot_unbound' | null {
  if (before.mint_status !== HELD_STATUS) return 'refused_not_pending';
  if (before.economic_snapshot_hash !== input.economicSnapshotHash) return 'refused_snapshot_unbound';
  return null;
}

function forgeCommitPromotionPatch(
  before: Record<string, unknown>,
  input: ForgeCommitPromotionInput,
  takeover: TakeoverCorroboration | null,
): Record<string, unknown> {
  const priorEvidence = canonicalMintOnceClaimEvidence(
    Array.isArray(before.mint_once_claim_evidence)
      ? before.mint_once_claim_evidence as MintOnceClaimEvidence[]
      : null,
  );
  const ownerEvidence = input.facts.claim.evidence;
  const alreadyHeld = priorEvidence.some((item) => stableStringify(item) === stableStringify(ownerEvidence));
  const nextEvidence = (alreadyHeld ? priorEvidence : [...priorEvidence, ownerEvidence])
    .sort((a, b) => a.claim.claim_kind.localeCompare(b.claim.claim_kind));
  return {
    mint_status: RELAY_STATUS_READY,
    mint_disposition: RELAY_STATUS_READY,
    disposition_reason_code: 'policy_eligible',
    estimatedPVT: legacyDisplayPvt(input.recordPointsAtomic),
    estimated_pvt_atomic: input.recordPointsAtomic,
    record_points_atomic: input.recordPointsAtomic,
    economic_eligibility_projection: input.projection,
    provider_confirmation: 'confirmed',
    provider_confirmed_at_ms: input.facts.confirmedAtMs,
    mint_once_claim_evidence: nextEvidence,
    mint_once_claim_evidence_hash: hashMintOnceClaimEvidence(nextEvidence),
    // The confirmed commit is now this row's: later witnesses find it, and its
    // registration waits the cross-witness window, as for an intake-confirmed row.
    commit_sha: input.facts.commitSha,
    ...(takeover !== null ? {
      corroboration_status: COMMIT_CROSS_WITNESS_CORROBORATION_STATUS,
      corroboration_source: takeover.incumbentPeId,
      corroboration_received_at: takeover.receivedAtMs,
    } : {}),
  };
}

function finiteTimestamp(row: Record<string, unknown>): number {
  return typeof row.timestamp === 'number' && Number.isFinite(row.timestamp) ? row.timestamp : 0;
}

function takeoverCorroboration(
  taker: Record<string, unknown>,
  decision: CommitTakeoverDecision,
): TakeoverCorroboration {
  return {
    incumbentPeId: decision.incumbentPeId,
    receivedAtMs: Math.max(finiteTimestamp(taker), finiteTimestamp(decision.incumbentBefore)),
  };
}

/** Read every takeover input (all reads, before any write of the caller's transaction). */
async function prepareTakeoverInTransaction(
  db: admin.firestore.Firestore,
  txn: admin.firestore.Transaction,
  input: ForgeCommitPromotionInput,
): Promise<{ readonly decision: CommitTakeoverDecision; readonly applyDemotion: () => void }> {
  const decision = await inspectPreparedCommitTakeoverInTransaction(db, txn, input.facts.claim);
  const applyDemotion = await prepareMeterIncumbentDemotion(db, txn, [
    { peId: decision.incumbentPeId, home: decision.incumbentHandle.home, voidedBy: input.peId },
  ], input.nowMs);
  return { decision, applyDemotion };
}

/** Write the takeover: re-own the claim, demote the incumbent (and its meter claims). */
function writeTakeover(
  db: admin.firestore.Firestore,
  txn: admin.firestore.Transaction,
  prepared: { readonly decision: CommitTakeoverDecision; readonly applyDemotion: () => void },
  aggregateWriter: EconomicAggregateWriter,
  nowMs: number,
): void {
  const { decision } = prepared;
  applyCommitTakeoverDecision(db, txn, decision, nowMs);
  txn.update(db.collection(decision.claimCollection).doc(decision.claimId), { expire_at: null });
  prepared.applyDemotion();
  aggregateWriter.applyMutation(
    decision.incumbentBefore as unknown as PEHistoryDocument,
    demotedIncumbentRow(decision, nowMs) as unknown as PEHistoryDocument,
  );
}

function assertOwnerPlan(input: ForgeCommitPromotionInput): void {
  const plan = input.facts.claim;
  if (plan.evidence.relation !== 'owner'
    || plan.evidence.claim.claim_kind !== 'commit'
    || plan.current_pe_id !== input.peId) {
    throw new MintOnceClaimRaceError();
  }
}

/** Apply one promotion to a pre-meter `pe_history` row INSIDE the caller's transaction. */
export async function applyForgeCommitPromotionInTransaction(
  db: admin.firestore.Firestore,
  txn: admin.firestore.Transaction,
  input: ForgeCommitPromotionInput,
): Promise<ForgeCommitPromotionOutcome> {
  const historyRef = db.collection('pe_history').doc(input.peId);
  const current = await txn.get(historyRef);
  if (!current.exists) return 'refused_not_pending';
  const before = (current.data() ?? {}) as Record<string, unknown>;
  const refusal = promotionPreconditionRefusal(before, input);
  if (refusal !== null) return refusal;

  let claimDecision;
  let takeover: Awaited<ReturnType<typeof prepareTakeoverInTransaction>> | null = null;
  try {
    assertOwnerPlan(input);
    if (input.facts.claim.commit_takeover !== undefined) {
      takeover = await prepareTakeoverInTransaction(db, txn, input);
    } else {
      claimDecision = await inspectPreparedMintOnceClaimInTransaction(db, txn, input.facts.claim);
    }
  } catch (error) {
    if (error instanceof MintOnceClaimRaceError) return 'refused_canonical_event_already_minted';
    throw error;
  }

  const corroboration = takeover !== null
    ? takeoverCorroboration(before, takeover.decision)
    : input.facts.resumedTakeover ?? null;
  const patch = forgeCommitPromotionPatch(before, input, corroboration);
  const after: Record<string, unknown> = { ...before, ...patch };
  const aggregateWriter = new EconomicAggregateWriter(db, txn, input.nowMs);
  await aggregateWriter.load([
    ...EconomicAggregateWriter.identitiesOf(before, after),
    ...(takeover !== null ? EconomicAggregateWriter.identitiesOf(takeover.decision.incumbentBefore) : []),
  ]);

  if (takeover !== null) writeTakeover(db, txn, takeover, aggregateWriter, input.nowMs);
  else if (claimDecision !== undefined) applyMintOnceClaimDecision(db, txn, claimDecision);
  txn.update(historyRef, patch);
  aggregateWriter.applyMutation(
    before as unknown as PEHistoryDocument,
    after as unknown as PEHistoryDocument,
  );
  aggregateWriter.commit();
  return 'promoted';
}

/**
 * The same promotion for a METERED held act (`meter_held_acts_v1/{relay_pe_id}`).
 * Claim first (against the held row as it stands), then transition through
 * `resolveHeldAct` with an `expect` that re-checks the hold, the snapshot hash
 * and the claim evidence the patch was built on — the order the completion
 * promoter uses, for the same reason: the reverse could promote an act whose
 * canonical event another witness had already minted.
 */
export async function applyForgeCommitPromotionToHeldAct(
  db: admin.firestore.Firestore,
  input: ForgeCommitPromotionInput,
): Promise<ForgeCommitPromotionOutcome> {
  const heldRef = privateRetentionCollection(db, METER_HELD_ACTS_COLLECTION).doc(input.peId);
  type Claimed =
    | { readonly row: Record<string, unknown>; readonly corroboration: TakeoverCorroboration | null }
    | { readonly refusal: 'refused_not_pending' | 'refused_snapshot_unbound' };
  let claimed: Claimed;
  try {
    assertOwnerPlan(input);
    claimed = await db.runTransaction(async (txn): Promise<Claimed> => {
      const held = await txn.get(heldRef);
      const row = held.exists ? (held.data() as Partial<HeldActDoc> | undefined)?.key?.row : undefined;
      if (row === undefined || row === null || typeof row !== 'object') {
        return { refusal: 'refused_not_pending' };
      }
      const refusal = promotionPreconditionRefusal(row, input);
      if (refusal !== null) return { refusal };
      if (input.facts.claim.commit_takeover !== undefined) {
        // The slot is taken and the incumbent demoted here; the release follows. Should the
        // release not land, the confirmation record remembers the takeover, so the next pass
        // (finding the slot this row's own) releases it with the same corroboration.
        const takeover = await prepareTakeoverInTransaction(db, txn, input);
        const corroboration = takeoverCorroboration(row, takeover.decision);
        const aggregateWriter = new EconomicAggregateWriter(db, txn, input.nowMs);
        await aggregateWriter.load(EconomicAggregateWriter.identitiesOf(takeover.decision.incumbentBefore));
        writeTakeover(db, txn, takeover, aggregateWriter, input.nowMs);
        txn.set(db.collection(FORGE_COMMIT_CONFIRMATIONS_COLLECTION).doc(input.peId), {
          took_over_pe_id: corroboration.incumbentPeId,
          took_over_received_at_ms: corroboration.receivedAtMs,
        }, { merge: true });
        aggregateWriter.commit();
        return { row, corroboration };
      }
      const decision = await inspectPreparedMintOnceClaimInTransaction(db, txn, input.facts.claim);
      applyMintOnceClaimDecision(db, txn, decision);
      return { row, corroboration: input.facts.resumedTakeover ?? null };
    });
  } catch (error) {
    if (error instanceof MintOnceClaimRaceError) return 'refused_canonical_event_already_minted';
    throw error;
  }
  if ('refusal' in claimed) return claimed.refusal;

  const patch = forgeCommitPromotionPatch(claimed.row, input, claimed.corroboration);
  const evidenceBuiltOn = stableStringify(claimed.row.mint_once_claim_evidence ?? null);
  const { resolveHeldAct } = await import('../meter/held-acts');
  const result = await resolveHeldAct(db, input.peId, patch, {
    nowMs: input.nowMs,
    expect: (before) => promotionPreconditionRefusal(before, input) === null
      && stableStringify(before.mint_once_claim_evidence ?? null) === evidenceBuiltOn,
  });
  switch (result.outcome) {
    case 'promoted':
    case 'promotion_refused':
      // `promotion_refused`: the row IS eligible; the act waits for its payee (payee retry pass).
      return 'promoted';
    case 'precondition_failed':
      return (result.before === null ? null : promotionPreconditionRefusal(result.before, input))
        ?? 'refused_not_pending';
    default:
      return 'refused_not_pending';
  }
}

/**
 * The confirmed commit's slot belongs to another witness that wins it (a
 * lower-base witness, or this one arrived too late to take it over): this row
 * stays non-minting and corroborates the incumbent, as an intake-time confirmed
 * delivery would have. The real cross-witness write (`commit-takeover.ts`):
 * first observation wins, best-effort, never a gate.
 */
export async function applyForgeCommitIncumbentCorroboration(
  db: admin.firestore.Firestore,
  input: { readonly heldPeId: string; readonly heldTimestampMs: number; readonly incumbentPeId: string },
): Promise<void> {
  const incumbent = await readActRow(db, input.incumbentPeId);
  const incumbentTs = incumbent?.row !== undefined ? finiteTimestamp(incumbent.row) : 0;
  await recordIncumbentCommitCorroboration(db, {
    incumbentPeId: input.incumbentPeId,
    corroboratingPeId: input.heldPeId,
    nowMs: Math.max(input.heldTimestampMs, incumbentTs),
  });
}
