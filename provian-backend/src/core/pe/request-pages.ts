import type { Firestore } from 'firebase-admin/firestore';
import { encodeKeysetCursor, type KeysetCursor } from '../pagination/keyset-cursor';
import { isPrivateFirestore, privateStorageId } from '../provenance/private-store';
import { privateOrderReady, readPrivateOrderPage } from '../provenance/private-order-query';

const REQUEST_PAGE_SIZE = 50;
type TimedRequest = { request_id: string; created_at_ms: number; expires_at_ms: number };

export interface RequestPage<T> {
  requests: T[];
  next_cursor: string | null;
}

export async function readRequestPage<T extends TimedRequest>(
  db: Firestore, collection: string,
  options: {
    partitions: ReadonlyArray<{ view: string; values: readonly string[] }>;
    order: 'created_at_ms' | 'expires_at_ms';
    cursor?: KeysetCursor;
    newerThan?: number;
    orderedOnly?: boolean;
    previous: () => Promise<T[]>;
  },
): Promise<RequestPage<T>> {
  const tie = isPrivateFirestore(db) ? (id: string) => privateStorageId(collection, id) : (id: string) => id;
  const compareTime = (x: T) => x[options.order];
  let found: T[];
  if (await privateOrderReady(db, collection)) {
    const pages = await Promise.all(options.partitions.map(({ view, values }) => readPrivateOrderPage<T>(
      db, collection, view, values, { limit: REQUEST_PAGE_SIZE + 1, cursor: options.cursor, newerThan: options.newerThan },
    )));
    found = [...new Map(pages.flat().map(row => [row.request_id, row])).values()];
  } else {
    if (options.orderedOnly) throw new Error('request_order_index_unavailable');
    const cursor = options.cursor;
    found = (await options.previous()).filter(row => !cursor || compareTime(row) < cursor.sortValue
      || compareTime(row) === cursor.sortValue && tie(row.request_id) < tie(cursor.documentId));
  }
  found.sort((a, b) => compareTime(b) - compareTime(a) || tie(b.request_id).localeCompare(tie(a.request_id)));
  const page = found.slice(0, REQUEST_PAGE_SIZE);
  const last = page[page.length - 1];
  return {
    requests: page,
    next_cursor: found.length > REQUEST_PAGE_SIZE ? encodeKeysetCursor(compareTime(last), last.request_id) : null,
  };
}
