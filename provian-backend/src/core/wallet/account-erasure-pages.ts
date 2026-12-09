import type { DocumentData, DocumentReference, Firestore, Transaction } from 'firebase-admin/firestore';
import { readAccountErasurePage } from '../provenance/private-store';

const ERASURE_PAGE_SIZE = 24;

export interface ErasureSpec {
  collection: string;
  equals: Readonly<Record<string, string>>;
  keep?: (data: DocumentData) => boolean;
  /** No patch means a deletion. A patch may keep an already-revoked record intact. */
  patch?: (data: DocumentData) => DocumentData | null;
  /** Remove related transport metadata in the same transaction as an exact owned row. */
  deleteWith?: (db: Firestore, data: DocumentData, id: string) => DocumentReference | null;
}

export async function applyAccountErasurePage(
  db: Firestore, spec: ErasureSpec, after: string | null, guard: (tx: Transaction) => Promise<void>,
) {
  const page = await readAccountErasurePage(db, spec.collection, spec.equals, after, ERASURE_PAGE_SIZE);
  if (page.rows.length === 0) return { next: page.next, rows: page.rows };
  const refs = page.rows.map(row => db.collection(spec.collection).doc(row.id));
  await db.runTransaction(async tx => {
    const [exact] = await Promise.all([tx.getAll(...refs), guard(tx)]);
    for (const snap of exact) {
      const row = snap.data();
      if (!row || !Object.entries(spec.equals).every(([key, value]) => row[key] === value) || spec.keep?.(row)) continue;
      if (!spec.patch) {
        const related = spec.deleteWith?.(db, row, snap.id);
        if (related) tx.delete(related);
        tx.delete(snap.ref);
      } else {
        const change = spec.patch(row);
        if (change) tx.update(snap.ref, change);
      }
    }
  });
  return { next: page.next, rows: page.rows };
}

export function readAccountWalletPage(db: Firestore, userId: string, after: string | null) {
  return readAccountErasurePage(db, 'wallets', { user_id: userId, type: 'human' }, after, 1);
}
