import type { Request, Response } from 'express';
import { FieldPath, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { decodeKeysetCursor, encodeKeysetCursor } from '../core/pagination/keyset-cursor';

const ADDRESS_PAGE_SIZE = 50;

/** The caller must scope the query to its authenticated owner before listing addresses. */
export async function respondWithAddressPage<T extends { proven_at: number }>(
  req: Request,
  res: Response,
  ownerQuery: Query,
  project: (row: QueryDocumentSnapshot) => T | null,
  responseFields: Record<string, unknown> = {},
): Promise<void> {
  const cursor = decodeKeysetCursor(req.query.cursor);
  if (req.query.cursor !== undefined && (!cursor || cursor.sortValue !== 0)) {
    res.status(400).json({ error: 'Invalid cursor' });
    return;
  }

  const ordered = ownerQuery.orderBy(FieldPath.documentId());
  const snap = await (cursor ? ordered.startAfter(cursor.documentId) : ordered).limit(ADDRESS_PAGE_SIZE + 1).get();
  const hasMore = snap.size > ADDRESS_PAGE_SIZE;
  if (hasMore && req.query.page !== '1' && !cursor) {
    res.status(426).json({ error: 'Update the app to see your full linked address history' });
    return;
  }

  const rows = snap.docs.slice(0, ADDRESS_PAGE_SIZE);
  const addresses = rows.map(project).filter((value): value is T => value !== null)
    .sort((a, b) => b.proven_at - a.proven_at);
  const next_cursor = hasMore ? encodeKeysetCursor(0, rows[rows.length - 1].id) : null;
  res.json({ ...responseFields, addresses, next_cursor });
}
