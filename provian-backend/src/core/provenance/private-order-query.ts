import { FieldPath, type Firestore } from 'firebase-admin/firestore';
import type { KeysetCursor } from '../pagination/keyset-cursor';
import {
  orderCertificateKey, orderKeys, orderPartition, orderTimestamp, PRIVATE_ORDER_FIELD, PRIVATE_ORDER_STATE_FIELD,
  PRIVATE_ORDER_VERSION, PRIVATE_ORDER_VERSIONS, PRIVATE_ORDER_VIEWS,
} from './private-order-keys';
import { decodePrivateRecord, isPrivateFirestore, privateStorageId, rawPrivateFirestore } from './private-store';
import { PRIVATE_RETENTION_STATE_COLLECTION, PRIVATE_RETENTION_STATE_DOC } from './private-retention';
import { bumpThreadCounts, THREAD_COUNTED_FIELD } from './private-thread-counts';
import { AUTHOR_MAPPINGS_COLLECTION, AUTHOR_MAPPING_COUNTED_FIELD, AUTHOR_MAPPING_COUNT_WRITER_FIELD, bumpAuthorMappingCount } from './private-author-mapping-counts';

const PAGE_SIZE = 100;
const MAX_BATCH_ORDER_PAGES = 4;
const ROLLOUT_DELAY_MS = 10 * 60_000;

function retentionRef(raw: Firestore) {
  return raw.collection(PRIVATE_RETENTION_STATE_COLLECTION).doc(PRIVATE_RETENTION_STATE_DOC);
}

export async function privateOrderReady(db: Firestore, collection: string, version = PRIVATE_ORDER_VERSION): Promise<boolean> {
  if (!isPrivateFirestore(db)) return false;
  const state = (await retentionRef(rawPrivateFirestore(db)).get()).data();
  return state?.[PRIVATE_ORDER_STATE_FIELD]?.[orderCertificateKey(collection, version)] === version;
}

/** Backfill only derived keys, concurrently with the new writer. Each transaction touches one bounded page. */
async function migrateOrderCollection(db: Firestore, collection: string, version: number, now: number): Promise<boolean> {
  const raw = rawPrivateFirestore(db);
  const stateRef = retentionRef(raw);
  const certificateKey = orderCertificateKey(collection, version);
  const progressRef = stateRef.parent.doc(`order-${collection}-v${version}`);
  return raw.runTransaction(async tx => {
    const [state, progress] = await tx.getAll(stateRef, progressRef);
    if (state.get('opaque_records_complete') !== true
      || state.data()?.[PRIVATE_ORDER_STATE_FIELD]?.[certificateKey] === version) return false;
    if (!progress.exists) {
      tx.create(progressRef, { start_after_ms: now + ROLLOUT_DELAY_MS });
      return false;
    }
    if (now < progress.get('start_after_ms')) return false;
    if (collection === AUTHOR_MAPPINGS_COLLECTION && state.get(AUTHOR_MAPPING_COUNT_WRITER_FIELD) !== true) {
      tx.update(stateRef, { [AUTHOR_MAPPING_COUNT_WRITER_FIELD]: true });
      return false;
    }
    const cursor = progress.get('cursor');
    const source = raw.collection(collection).orderBy(FieldPath.documentId()).limit(PAGE_SIZE);
    const page = await tx.get(typeof cursor === 'string' ? source.startAfter(cursor) : source);
    for (const doc of page.docs) {
      const row = decodePrivateRecord(collection, doc.id, doc.data(), db);
      if (doc.get('_provian_store') !== 1 || privateStorageId(collection, row.id) !== doc.id) {
        throw new Error('Invalid private record in ordered migration');
      }
      const patch: FirebaseFirestore.DocumentData = { [PRIVATE_ORDER_FIELD]: orderKeys(collection, row.id, row.data, privateStorageId) };
      if (collection === 'commons_threads' && doc.get(THREAD_COUNTED_FIELD) !== true) {
        bumpThreadCounts(raw, tx, undefined, row.data, privateStorageId);
        patch[THREAD_COUNTED_FIELD] = true;
      }
      if (collection === AUTHOR_MAPPINGS_COLLECTION && doc.get(AUTHOR_MAPPING_COUNTED_FIELD) !== true) {
        bumpAuthorMappingCount(raw, tx, undefined, row.data, privateStorageId);
        patch[AUTHOR_MAPPING_COUNTED_FIELD] = true;
      }
      tx.update(doc.ref, patch);
    }
    if (page.size < PAGE_SIZE) {
      tx.update(stateRef, { [`${PRIVATE_ORDER_STATE_FIELD}.${certificateKey}`]: version });
      tx.delete(progressRef);
    } else {
      tx.update(progressRef, { cursor: page.docs[page.docs.length - 1].id });
    }
    return page.size === PAGE_SIZE;
  });
}

export async function advancePrivateOrderMigration(db: Firestore, now = Date.now()): Promise<void> {
  const state = (await retentionRef(rawPrivateFirestore(db)).get()).data();
  if (state?.opaque_records_complete !== true) return;
  for (const collection of Object.keys(PRIVATE_ORDER_VIEWS)) {
    const baseReady = state[PRIVATE_ORDER_STATE_FIELD]?.[collection] === PRIVATE_ORDER_VERSION;
    const version = (baseReady && PRIVATE_ORDER_VERSIONS[collection]) || PRIVATE_ORDER_VERSION;
    if (state[PRIVATE_ORDER_STATE_FIELD]?.[orderCertificateKey(collection, version)] === version) continue;
    const pageLimit = collection === 'meter_batches_v1' ? MAX_BATCH_ORDER_PAGES : 1;
    for (let page = 0; page < pageLimit; page++) {
      if (!(await migrateOrderCollection(db, collection, version, now))) break;
    }
  }
}

type PageOptions = {
  readonly limit: number;
  readonly cursor?: KeysetCursor;
  readonly newerThan?: number;
  readonly olderThan?: number;
  readonly direction?: 'asc' | 'desc';
};

/** Call after readiness. Even many records with the same timestamp use a bounded, unique key. */
export async function readPrivateOrderPage<T>(
  db: Firestore, collection: string, name: string, partition: readonly string[], options: PageOptions,
  project: (data: FirebaseFirestore.DocumentData, id: string) => T = data => data as T,
): Promise<T[]> {
  const view = PRIVATE_ORDER_VIEWS[collection]?.[name];
  if (!view || partition.length !== view.fields.length || !Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 500) {
    throw new Error('Invalid private ordered view request');
  }
  const prefix = orderPartition(collection, name, partition, privateStorageId);
  const field = `${PRIVATE_ORDER_FIELD}.${name}`;
  const lower = options.newerThan === undefined ? prefix : `${prefix}${orderTimestamp(options.newerThan)}~`;
  const upper = options.olderThan === undefined ? `${prefix}~` : `${prefix}${orderTimestamp(options.olderThan)}`;
  let query = rawPrivateFirestore(db).collection(collection)
    .where(field, '>=', lower).where(field, '<', upper).orderBy(field, options.direction ?? 'desc').limit(options.limit);
  if (options.cursor) {
    query = query.startAfter(`${prefix}${orderTimestamp(options.cursor.sortValue)}.${privateStorageId(collection, options.cursor.documentId)}`);
  }
  const page = await query.get();
  return page.docs.map(doc => {
    const row = decodePrivateRecord(collection, doc.id, doc.data(), db);
    if (doc.get('_provian_store') !== 1 || doc.id !== privateStorageId(collection, row.id)
      || !view.fields.every((key, index) => row.data[key] === partition[index])
      || orderKeys(collection, row.id, row.data, privateStorageId)[name] !== doc.get(field)) {
      throw new Error('Private ordered view binding invalid');
    }
    return project(row.data, row.id);
  });
}

/** A bounded first page for an existing private collection reader. During migration the
 * existing query stays authoritative until every stored row has the ordered key. */
export async function listPrivateOwnerRows<T>(
  db: Firestore,
  collection: string,
  ownerId: string,
  orderField: string,
  views: ReadonlyArray<readonly [field: string, index: string]>,
  limit: number,
): Promise<T[]> {
  const ready = await privateOrderReady(db, collection);
  const groups = await Promise.all(views.map(async ([field, index]) => {
    if (ready) return readPrivateOrderPage<T>(db, collection, index, [ownerId], { limit });
    const snapshot = await db.collection(collection)
      .where(field, '==', ownerId).orderBy(orderField, 'desc').limit(limit).get();
    return snapshot.docs.map(doc => doc.data() as T);
  }));
  return groups.flat();
}
