import { privateRetentionCollection } from '../provenance/private-retention';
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
 * ── WHAT ONE PROMOTION COMMITS ───────────────────────────────────────────────
 * 1. re-reads the held row: still `pending_evidence`, sealed snapshot hash
 * unmoved (a moved row is refused, nothing written);
 * 2. holds the `commit` mint-once slot for (economic actor, commit) through
 * the same crash-safe `inspectPreparedMintOnceClaimInTransaction` every
 * record-time claim uses. A held row reserved that slot when it sealed, so
 * this normally re-confirms its own ownership; a slot another PE owns is
 * refused by name (`refused_canonical_event_already_minted`);
 * 3. records the owner evidence on the row when it is not already there;
 * 4. flips the MUTABLE disposition fields to eligible beside an immutable
 * `economic_eligibility_projection` the kernel validates on every settlement
 * read (`pending_evidence -> eligible` in mode (b), one `evidence` item
 * naming the commit, the canonical event the row sealed);
 * 5. applies the aggregate delta of the status flip in the same transaction.
 * The sealed `economic_snapshot` is never touched: the row releases at exactly
 * the value it sealed with. Provider confirmation is evidence, not a
 * corroboration, so no corroboration lift is stamped.
 */

import type admin from 'firebase-admin';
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
  /** The prepared `commit` mint-once claim for (economic actor, commit), relation `owner`. */
  readonly claim: PreparedMintOnceClaim;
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
  };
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
  try {
    assertOwnerPlan(input);
    claimDecision = await inspectPreparedMintOnceClaimInTransaction(db, txn, input.facts.claim);
  } catch (error) {
    if (error instanceof MintOnceClaimRaceError) return 'refused_canonical_event_already_minted';
    throw error;
  }

  const patch = forgeCommitPromotionPatch(before, input);
  const after: Record<string, unknown> = { ...before, ...patch };
  const aggregateWriter = new EconomicAggregateWriter(db, txn, input.nowMs);
  await aggregateWriter.load(EconomicAggregateWriter.identitiesOf(before, after));

  applyMintOnceClaimDecision(db, txn, claimDecision);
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
    | { readonly row: Record<string, unknown> }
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
      const decision = await inspectPreparedMintOnceClaimInTransaction(db, txn, input.facts.claim);
      applyMintOnceClaimDecision(db, txn, decision);
      return { row };
    });
  } catch (error) {
    if (error instanceof MintOnceClaimRaceError) return 'refused_canonical_event_already_minted';
    throw error;
  }
  if ('refusal' in claimed) return claimed.refusal;

  const patch = forgeCommitPromotionPatch(claimed.row, input);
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
