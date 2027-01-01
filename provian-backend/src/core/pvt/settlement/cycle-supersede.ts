/**
 * settlement runtime — un-wedging the refused UTC day.
 *
 * Genesis and standard runs share the UTC day's base id. Paid payouts
 * and first-record sweeps use separate ids but advance the same cursor.
 * An interrupted day can resume on a fresh suffix only when applied
 * batches from other cycles account for the entire forward gap.
 *
 * THE FIX, AND WHY IT IS SHAPED THIS WAY: on `cycle_closed`, supersede with a suffixed cycle
 * id (`-r2`, `-r3`, …) ONLY when the closed cycle has NO unresolved batch at all. This is
 * deliberately STRICTER than "no batch in a submitted state" *
 * - `submitted` a recorded attempt whose transaction may have been accepted by the node.
 * Abandoning it is exactly the deadlock exists to prevent: if that transaction
 * mines, the kernel carries settled claims the durable ledger records as unsettled, and
 * every later cycle dies on `ClaimAlreadySettled`. Never supersede past one.
 * - `reserved` a crash orphan between reservation and first record. Nothing signed was
 * durably recorded, but its allocated nonce and crash-recovery adjudication belong to
 * the cycle that owns it. The runner's own resume path is the only code that may repair
 * it; superseding around it would strand that adjudication. Refuse these too.
 *
 * - `mined` a success receipt seen but not yet at the safe-head depth; it is
 * unresolved until final, exactly like `submitted`.
 *
 * CORRECTED. This comment used to claim every cycle-closing stop happens before
 * reserve/sign, so a closed cycle always had an empty unresolved set. That was false:
 * `replacement_budget_exhausted`, `transaction_limit` on a replacement, an approval refusal on
 * a replacement, a post-revert `epoch_gate_closed` / `resumption_abort`, and `run_time_limit`
 * all stop AFTER a transaction was broadcast, and all closed the cycle around a live
 * `submitted` batch — which nothing then ever looked at again (the July residual). The
 * cross-cycle reconciler (`reconcileStrandedSettlements` in `settlement-cycle-runner.ts`) now
 * runs BEFORE this resolution on every run and adopts every unresolved batch in any cycle, so a
 * closed cycle reaching this check with an unresolved batch means the reconciler could not
 * resolve it THIS run (its nonce is still live): refusing is correct, and the next run adopts
 * it again at the same nonce — it is no longer an operator's manual job.
 *
 * READ-ONLY by construction: this module writes nothing. The superseded cycle keeps its
 * history; its unsettled claims stay `settled:false` in the ledger and are re-selected by
 * the fresh cycle exactly as backlog is on any other day.
 */

import { decodeSettlementCalldata } from './batch-approval';
import {
  SETTLEMENT_BATCHES_COLLECTION,
  SETTLEMENT_BATCH_SCHEMA,
  readCycle,
  type SettlementBatchDoc,
  type SettlementCycleDoc,
  SETTLEMENT_CYCLES_COLLECTION,
  listUnresolvedBatches,
  type SettlementDb,
} from './durable-settlement-store';

/**
 * Runaway backstop, far above any real day: a UTC day that refuses twenty times over has a
 * systemic problem a new cycle id will not fix, and an unbounded loop over Firestore reads
 * is its own defect.
 */
export const MAX_CYCLE_SUPERSESSIONS = 20;

export type EffectiveCycleResolution =
  | {
    readonly kind: 'ok';
    readonly cycleId: string;
    /** Closed-and-empty cycle ids skipped to reach `cycleId`. Empty on a normal day. */
    readonly supersededCycleIds: readonly string[];
  }
  | {
    readonly kind: 'refused';
    readonly reason: 'closed_cycle_has_unresolved_batches' | 'supersede_limit';
    readonly cycleId: string;
    /** Statuses of the unresolved batches that blocked supersession. */
    readonly unresolvedStatuses: readonly string[];
  };

function suffixedCycleId(baseCycleId: string, ordinal: number): string {
  return ordinal === 1 ? baseCycleId : `${baseCycleId}-r${ordinal}`;
}

/**
 * Resolve the cycle id a settlement run may actually use.
 *
 * Walks `base`, `base-r2`, `base-r3`, … and returns the first id that is fresh (no doc) or
 * still `active` (normal resume; the lease machinery owns contention from there). A closed
 * cycle is stepped over ONLY when `listUnresolvedBatches` returns nothing for it; a closed
 * cycle holding a `submitted` or `reserved` batch refuses resolution entirely — that state
 * needs an operator, not a fresh id.
 */
export async function resolveEffectiveCycleId(
  db: SettlementDb,
  baseCycleId: string,
  log: (line: string) => void = () => {},
): Promise<EffectiveCycleResolution> {
  const superseded: string[] = [];

  for (let ordinal = 1; ordinal <= MAX_CYCLE_SUPERSESSIONS; ordinal += 1) {
    const cycleId = suffixedCycleId(baseCycleId, ordinal);
    const snap = await db.collection(SETTLEMENT_CYCLES_COLLECTION).doc(cycleId).get();
    const data = snap.exists ? snap.data() : undefined;

    if (data === undefined) {
      return { kind: 'ok', cycleId, supersededCycleIds: superseded };
    }
    if ((data as { status?: unknown }).status === 'active') {
      // An active cycle is resumable; whether THIS worker may run it is the lease's call.
      return { kind: 'ok', cycleId, supersededCycleIds: superseded };
    }

    // Closed (completed / stopped / malformed — all fail toward the batch check).
    const unresolved = await listUnresolvedBatches(db, cycleId);
    if (unresolved.length > 0) {
      const statuses = unresolved.map((batch) => batch.status);
      log(`CYCLE SUPERSEDE refused: ${cycleId} is closed holding ${unresolved.length} `
        + `unresolved batch(es) [${statuses.join(', ')}] — an operator must reconcile them.`);
      return {
        kind: 'refused',
        reason: 'closed_cycle_has_unresolved_batches',
        cycleId,
        unresolvedStatuses: statuses,
      };
    }
    superseded.push(cycleId);
  }

  return {
    kind: 'refused',
    reason: 'supersede_limit',
    cycleId: suffixedCycleId(baseCycleId, MAX_CYCLE_SUPERSESSIONS),
    unresolvedStatuses: [],
  };
}

/** Called under both leases after reconciliation. Only an idle day cycle
 * can yield to a new one. Walk backwards from the observed cursor using
 * the finality index. Each interval must have one canonical applied owner,
 * with the exact cursor range in its kernel calldata. No inference from
 * the size of the gap, a nonce, or a batch that was merely broadcast. */
export async function supersedableDayBase(
  db: SettlementDb,
  cycle: SettlementCycleDoc,
  observed: bigint,
  verify: (batch: SettlementBatchDoc) => Promise<'canonical' | 'reorged' | 'unavailable'>,
): Promise<{ day: string } | 'unavailable' | null> {
  const day = /^(epoch[0-9]+-\d{4}-\d{2}-\d{2})(?:-r\d+)?$/.exec(cycle.cycle_id)?.[1];
  const durable = BigInt(cycle.cursor_next);
  if (!day || observed <= durable || observed > BigInt(Number.MAX_SAFE_INTEGER)
    || (await listUnresolvedBatches(db, cycle.cycle_id)).length) return null;
  let unavailable = false;
  let end = observed;
  while (end > durable) {
    const page = await db.collection(SETTLEMENT_BATCHES_COLLECTION).where('cursor_end_n', '==', Number(end)).get();
    const candidates = page.docs.filter(doc => {
      const data = doc.data();
      return data?.status === 'confirmed' && data.applied === true;
    });
    if (candidates.length !== 1) return null;
    const batch = candidates[0].data() as unknown as SettlementBatchDoc;
    if (batch.schema_version !== SETTLEMENT_BATCH_SCHEMA || batch.batch_id !== candidates[0].id
      || batch.cycle_id === cycle.cycle_id || batch.epoch !== cycle.epoch || batch.policy_hash !== cycle.policy_hash
      || batch.finality_verified !== true || batch.cursor_end !== String(end)) return null;
    // Tie the receipt to the successful settlement attempt that advanced
    // this batch. A canonical receipt alone could belong to another send.
    if (!batch.confirmed_tx_hash || !batch.attempts?.some(attempt =>
      attempt.tx_hash === batch.confirmed_tx_hash && attempt.mined?.status === 'success'
      && attempt.kind !== 'cancel' && attempt.mined.block_number === batch.confirmed_block_number)) return null;
    const decoded = decodeSettlementCalldata(batch.calldata);
    if (decoded.kind === 'undecodable' || decoded.kind !== batch.lane) return null;
    const { header, claims } = decoded;
    const start = header.finalizedCursorStart;
    if (start < durable || start >= end || header.finalizedCursorEnd !== end || String(start) !== batch.cursor_start
      || header.batchId.toLowerCase() !== batch.batch_id || header.epoch !== BigInt(cycle.epoch)
      || header.policyHash.toLowerCase() !== cycle.policy_hash || claims.length !== batch.claim_count
      || BigInt(claims.length) !== end - start) return null;
    const owner = await readCycle(db, batch.cycle_id);
    if (!owner || owner.cycle_id !== batch.cycle_id || owner.signer !== cycle.signer
      || owner.epoch !== cycle.epoch || owner.policy_hash !== cycle.policy_hash
      || BigInt(owner.cursor_start) > start || BigInt(owner.cursor_next) < end) return null;
    // Even if a receipt cannot be read, check the remaining durable ranges.
    // A missing interval is an unexplained gap, never a retryable read.
    if (!unavailable) {
      const verdict = await verify(batch);
      if (verdict === 'reorged') return null;
      unavailable = verdict === 'unavailable';
    }
    end = start;
  }
  return unavailable ? 'unavailable' : { day };
}
