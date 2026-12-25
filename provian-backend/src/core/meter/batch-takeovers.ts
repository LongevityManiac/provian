/**
 * The takeovers a batch's acts won, applied in the transaction that commits the batch.
 *
 * A better witness of an act (a push over the device's commit, an on-chain release over an
 * off-chain confirmation) takes the act's claim and demotes the witness that held it. Both belong to
 * the same commit as the taker's own seal: stored earlier, a batch that then failed or was priced
 * again would leave the incumbent demoted while the taker no longer knew whom it had displaced.
 */
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import type { PEHistoryDocument } from '../../pe-history';
import {
  applyCommitTakeoverDecision,
  demotedIncumbentRow,
  inspectPreparedCommitTakeoverInTransaction,
} from '../pvt/commit-takeover';
import {
  applyCompletionTakeoverDecision,
  demotedCompletionIncumbentRow,
  inspectPreparedCompletionTakeoverInTransaction,
} from '../pvt/completion-takeover';
import { MintOnceClaimRaceError, type PreparedMintOnceClaim } from '../pvt/mint-once-claim';
import { EconomicAggregateWriter } from '../pvt/policy/economic-aggregate';
import { prepareMeterIncumbentDemotion } from './demote-meter-incumbents';

export interface StagedTakeover {
  readonly plan: PreparedMintOnceClaim;
  /** The taker's record time, stamped on the incumbent it demotes. */
  readonly takenAtMs: number;
}

export function isTakeoverPlan(plan: PreparedMintOnceClaim): boolean {
  return plan.commit_takeover !== undefined || plan.completion_takeover !== undefined;
}

/** The batch-scoped name of a claim one of its acts has already taken over. */
export function stagedTakeoverKey(claimId: string): string {
  return `takeover:${claimId}`;
}

/**
 * Read phase: every incumbent must still hold its claim, still be payable and not yet be committed
 * to a payout, or this throws `MintOnceClaimRaceError`. Returns the write phase. The caller's
 * aggregate writer carries the demotions, since the taker and its incumbent share an identity.
 */
export async function prepareBatchTakeovers(
  db: Firestore,
  txn: Transaction,
  takeovers: readonly StagedTakeover[],
  aggregateWriter: EconomicAggregateWriter,
  nowMs: number,
): Promise<() => void> {
  if (takeovers.length === 0) return () => {};
  const claimIds = takeovers.map(({ plan }) => plan.evidence.claim.claim_id);
  if (new Set(claimIds).size !== claimIds.length) throw new Error('meter_batch_claim_taken_over_twice');
  const writes: (() => void)[] = [];
  const demoted: { peId: string; home: string; voidedBy: string }[] = [];
  for (const { plan, takenAtMs } of takeovers) {
    const inspected = plan.commit_takeover !== undefined
      ? await inspectPreparedCommitTakeoverInTransaction(db, txn, plan)
        .then((decision) => ({ decision, after: demotedIncumbentRow(decision, takenAtMs),
          apply: () => applyCommitTakeoverDecision(db, txn, decision, takenAtMs) }))
      : await inspectPreparedCompletionTakeoverInTransaction(db, txn, plan)
        .then((decision) => ({ decision, after: demotedCompletionIncumbentRow(decision, takenAtMs),
          apply: () => applyCompletionTakeoverDecision(db, txn, decision, takenAtMs) }));
    const { decision, after, apply } = inspected;
    const before = decision.incumbentBefore as unknown as PEHistoryDocument;
    await aggregateWriter.load(EconomicAggregateWriter.identitiesOf(before));
    demoted.push({ peId: decision.incumbentPeId, home: decision.incumbentHandle.home, voidedBy: decision.newOwnerClaim.owner_pe_id });
    writes.push(() => {
      apply();
      txn.update(db.collection(decision.claimCollection).doc(decision.claimId), { expire_at: null });
      aggregateWriter.applyMutation(before, after as unknown as PEHistoryDocument);
    });
  }
  const applyDemotions = await prepareMeterIncumbentDemotion(db, txn, demoted, nowMs);
  return () => {
    for (const write of writes) write();
    applyDemotions();
  };
}

/**
 * An incumbent that changed between pricing and commit changes how the taker prices, so the whole
 * batch is priced again, once. A second change is left to the caller's own re-send or replay.
 */
export async function repriceTakeoverRace<T>(price: () => Promise<T>): Promise<T> {
  try {
    return await price();
  } catch (error) {
    if (!(error instanceof MintOnceClaimRaceError)) throw error;
    return price();
  }
}
