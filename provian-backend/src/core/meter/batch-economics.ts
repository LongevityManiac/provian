import type { DocumentData, Firestore, QuerySnapshot, Transaction } from 'firebase-admin/firestore';
import type { PEHistoryDocument } from '../../pe-history';
import { EconomicAggregateWriter, rowContribution, rowIdentityKeys, type AggregateRole } from '../pvt/policy/economic-aggregate';
import { METER_BATCHES_COLLECTION, type MeterPendingClaim } from './meter-store';
import { batchClaims, batchRetention } from './batch-retention';
import type { MeterActOutcome } from './meter-seal';

export interface BatchEconomicTotal {
  readonly identity: string;
  readonly role: AggregateRole;
  readonly category: string;
  readonly count: number;
  readonly rated: string;
  readonly fixed: string;
}

/** Compact sums of already verified pricing inputs; no act identities, bodies or snapshots. */
export function batchEconomicTotals(outcomes: readonly MeterActOutcome[], atMs: number): BatchEconomicTotal[] {
  const sums = new Map<string, BatchEconomicTotal>();
  for (const outcome of outcomes) {
    if (outcome.home !== 'batch' || outcome.row.mint_status !== 'eligible') continue;
    const row = outcome.row as unknown as PEHistoryDocument;
    for (const { identity, role } of rowIdentityKeys(row)) {
      const contribution = rowContribution(row, role, atMs);
      if (contribution.integrityFailure || contribution.settlementInput === null) throw new Error('batch_economic_input_invalid');
      const key = JSON.stringify([identity, role, contribution.category]);
      const old = sums.get(key);
      sums.set(key, { identity, role, category: contribution.category, count: (old?.count ?? 0) + 1,
        rated: (BigInt(old?.rated ?? '0') + contribution.settlementInput.rated).toString(),
        fixed: (BigInt(old?.fixed ?? '0') + contribution.settlementInput.fixed).toString() });
    }
  }
  return [...sums.values()];
}

/** `actorId` is the batch's actor: a beneficiary total is also kept by the agent that earned it. */
export function applyBatchEconomicTotals(writer: EconomicAggregateWriter, totals: readonly BatchEconomicTotal[],
  sign: 1 | -1, moveStatus: boolean, actorId: string): void {
  for (const t of totals) writer.applyBatchPending(t.identity, t.role, t.category,
    BigInt(t.rated), BigInt(t.fixed), t.count, sign, moveStatus, actorId);
}

/** Missing roles mean the whole-batch rule was used for this aggregate. */
export function pendingBatchTotals(batch: DocumentData): BatchEconomicTotal[] {
  const totals = (batch.economic_totals ?? []) as BatchEconomicTotal[];
  return batch.economic_settled ? [] : totals.filter(t => !batch.economic_paid_roles?.includes(t.role));
}

async function reconcileBatch(db: Firestore, txn: Transaction, batch: DocumentData, claims: QuerySnapshot,
  nowMs: number, apply: boolean, event?: { key: string; settled: boolean }) {
  const totals = batch.economic_totals as BatchEconomicTotal[];
  const keys = batch.economic_claim_keys as string[];
  if (!Array.isArray(totals) || !Array.isArray(keys)) throw new Error('batch_economic_state_invalid');
  const paid = new Set<string>(batch.economic_paid_claim_keys ?? []);
  const live = new Map(claims.docs.map(doc => [doc.id, doc.data()]));
  if (event) {
    if (keys.includes(event.key)) {
      if (event.settled) paid.add(event.key);
      else paid.delete(event.key);
    }
  } else {
    // Expired paid siblings survive only in the durable key set.
    for (const key of keys) {
      const row = live.get(key);
      if (row?.state === 'settled') paid.add(key);
      else if (row) paid.delete(key);
      else if (!paid.has(key)) throw new Error('missing_unpaid_batch_claim');
    }
  }
  const unpaid = keys.filter(k => !paid.has(k));
  const complete = unpaid.length === 0;
  const wasComplete = batch.economic_settled === true;
  // Only the outstanding claims need to be classified. A paid sibling can
  // expire while the other payee waits. Sole and agent both credit the actor.
  const outstanding = unpaid.map(k => live.get(k)?.leg);
  const roles = [...new Set(totals.map(t => t.role))].filter(role => outstanding.every(leg =>
    leg === 'beneficiary' ? role !== 'beneficiary' : (leg === 'agent' || leg === 'sole') && role !== 'contributor'));
  const before = new Set(pendingBatchTotals(batch));
  const changes = totals.filter(t => before.has(t) === roles.includes(t.role));
  const changed = changes.length > 0 || complete !== wasComplete
    || JSON.stringify([...paid].sort()) !== JSON.stringify(batch.economic_paid_claim_keys ?? []);
  if (apply && changed) {
    const writer = new EconomicAggregateWriter(db, txn, nowMs);
    await writer.load((complete !== wasComplete ? totals : changes).map(t => t.identity));
    for (const t of changes) applyBatchEconomicTotals(writer, [t], before.has(t) ? -1 : 1, false, String(batch.actor_id));
    // Mint status and the writeback tally count whole acts, independent of
    // which wallet still has a pending amount.
    if (complete !== wasComplete) {
      for (const t of totals) writer.applyBatchPending(t.identity, t.role, t.category,
        0n, 0n, t.count, complete ? -1 : 1, true, String(batch.actor_id));
    }
    writer.commit();
  }
  return { changed, patch: { economic_paid_claim_keys: [...paid].sort(), economic_paid_roles: roles, economic_settled: complete },
    minted: complete && !wasComplete ? totals.filter(t => t.role === 'contributor').reduce((sum, t) => sum + t.count, 0) : 0 };
}

export async function repairBatchPending(db: Firestore, hash: string, apply = false): Promise<boolean> {
  const ref = db.collection(METER_BATCHES_COLLECTION).doc(hash);
  return db.runTransaction(async tx => {
    const batch = (await tx.get(ref)).data();
    if (!batch?.per_batch_pricing || batch.economic_settled) return false;
    const result = await reconcileBatch(db, tx, batch, await batchClaims(db, tx, hash), Date.now(), apply);
    if (apply && result.changed) tx.update(ref, result.patch);
    return result.changed;
  });
}

/** Each batch's completion is tracked once, independently of expiring member claims. */
export async function noteBatchClaimSettlement(db: Firestore, claim: Pick<MeterPendingClaim, 'unit' | 'batch_hash' | 'claim_key'>, settled: boolean, nowMs: number,
  // Direct claims must transition in the same transaction as their batch.
  // Otherwise a simultaneous terminal hold release can restore a stale expiry.
  writeDirect?: (tx: Transaction) => void): Promise<number> {
  if (claim.unit === 'payout') return 0;
  const ref = db.collection(METER_BATCHES_COLLECTION).doc(claim.batch_hash);
  return db.runTransaction(async txn => {
    const snap = await txn.get(ref);
    const batch = snap.data();
    if (!batch || batch.per_batch_pricing !== true) { writeDirect?.(txn); return 0; }
    const allClaims = await batchClaims(db, txn, claim.batch_hash);
    const allComplete = settled && allClaims.docs.every(doc => doc.id === claim.claim_key || ['settled', 'void'].includes(String(doc.data().state)));
    const retention = await batchRetention(db, txn, claim.batch_hash, batch, allComplete, nowMs);
    const result = await reconcileBatch(db, txn, batch, allClaims, nowMs, true, { key: claim.claim_key, settled });
    writeDirect?.(txn);
    txn.update(ref, { ...result.patch, ...retention });
    return result.minted;
  });
}
