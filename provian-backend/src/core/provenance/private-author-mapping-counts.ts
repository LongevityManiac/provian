import { FieldValue, type DocumentData, type Firestore, type Transaction } from 'firebase-admin/firestore';

export const AUTHOR_MAPPINGS_COLLECTION = 'agent_author_mappings';
export const AUTHOR_MAPPING_COUNTED_FIELD = '_provian_author_mapping_counted';
export const AUTHOR_MAPPING_COUNT_WRITER_FIELD = 'author_mapping_counts_writable';
export const AUTHOR_MAPPING_COUNTS_COLLECTION = 'agent_author_mapping_counts_v1';

function creditedWallet(row: DocumentData | undefined): string | null {
  return row?.status === 'active' && typeof row.agent_wallet_id === 'string' ? row.agent_wallet_id : null;
}

/** Update the display count in the mapping's transaction, including revocation and owner rebinds. */
export function bumpAuthorMappingCount(
  db: Firestore, tx: Transaction, previous: DocumentData | undefined, next: DocumentData | undefined,
  digest: (collection: string, id: string) => string,
): void {
  const before = creditedWallet(previous);
  const after = creditedWallet(next);
  if (before === after) return;
  const ref = (wallet: string) => db.collection(AUTHOR_MAPPING_COUNTS_COLLECTION).doc(digest(AUTHOR_MAPPING_COUNTS_COLLECTION, wallet));
  if (before !== null) tx.set(ref(before), { active: FieldValue.increment(-1) }, { merge: true });
  if (after !== null) tx.set(ref(after), { active: FieldValue.increment(1) }, { merge: true });
}
