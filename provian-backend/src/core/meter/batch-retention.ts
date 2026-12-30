import type { DocumentData, Firestore, Transaction } from 'firebase-admin/firestore';
import { privateRetentionCollection } from '../provenance/private-retention';
import { expireAt, METER_HELD_ACTS_COLLECTION, METER_PENDING_CLAIMS_COLLECTION, METER_SETTLED_CLAIM_LIFETIME_MS } from './meter-store';
import { batchHasWaitingMailboxPage } from './pe-mailbox';

export async function batchClaims(db: Firestore, tx: Transaction, hash: string) {
  return tx.get(db.collection(METER_PENDING_CLAIMS_COLLECTION).where('batch_hash', '==', hash));
}

/** Holds have no payable claim yet. Read their actual records in the transaction
 * that closes the batch. Only disregard rows deleted in that very transaction.
 * Older batches kept the held ids among all retained ids. */
export async function batchRetention(db: Firestore, tx: Transaction, hash: string, batch: DocumentData,
  claimsDone: boolean, nowMs: number, removing: ReadonlySet<string> = new Set()) {
  const open = { settlement_complete: false, expire_at: null };
  if (!claimsDone) return open;
  const ids: unknown = batch.initial_held_act_ids ?? batch.retained_act_ids ?? [];
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && id.length > 0)) {
    throw new Error('invalid_batch_hold_index');
  }
  const candidates = ids.filter(id => !removing.has(id));
  if (candidates.length) {
    const holds = privateRetentionCollection(db, METER_HELD_ACTS_COLLECTION);
    for (let i = 0; i < candidates.length; i += 32) {
      const rows = await Promise.all(candidates.slice(i, i + 32).map(id => tx.get(holds.doc(id))));
      if (rows.some(row => row.exists)) return open;
    }
  }
  const expire = batch.anchored === true && !await batchHasWaitingMailboxPage(tx, db, hash);
  return { settlement_complete: true,
    expire_at: expire ? expireAt(nowMs + METER_SETTLED_CLAIM_LIFETIME_MS) : null };
}
