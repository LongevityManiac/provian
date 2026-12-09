import { FieldValue, type DocumentData, type Firestore, type Transaction } from 'firebase-admin/firestore';

export const THREAD_COUNTED_FIELD = '_provian_thread_counted';
export const THREAD_COUNTS_COLLECTION = 'commons_thread_counts_v1';

function contributions(data: DocumentData | undefined): Map<string, boolean> {
  const parties = new Map<string, boolean>();
  if (!data) return parties;
  for (const id of [data.party_a, data.party_b]) {
    if (typeof id === 'string' && id.length > 0) parties.set(id, data.last_message_at > (data.read_cursors?.[id] ?? 0));
  }
  return parties;
}

/** Writes only when a thread's existence or unread state changes, in the thread transaction. */
export function bumpThreadCounts(
  db: Firestore, tx: Transaction, previous: DocumentData | undefined, next: DocumentData | undefined,
  digest: (collection: string, id: string) => string,
): void {
  const before = contributions(previous);
  const after = contributions(next);
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const total = Number(after.has(id)) - Number(before.has(id));
    const unread = Number(after.get(id) === true) - Number(before.get(id) === true);
    if (!total && !unread) continue;
    tx.set(db.collection(THREAD_COUNTS_COLLECTION).doc(digest(THREAD_COUNTS_COLLECTION, id)), {
      total: FieldValue.increment(total), unread: FieldValue.increment(unread),
    }, { merge: true });
  }
}
