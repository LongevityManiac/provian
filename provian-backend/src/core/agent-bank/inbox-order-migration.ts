import { FieldPath, type Firestore } from 'firebase-admin/firestore';
import {
  decodePrivateRecord,
  isPrivateInboxCollection,
  privateStorageId,
  rawPrivateFirestore,
  PRIVATE_INBOX_ORDER_FIELD,
  PRIVATE_INBOX_ORDER_VERSION,
} from '../provenance/private-store';
import { PRIVATE_RETENTION_STATE_COLLECTION, PRIVATE_RETENTION_STATE_DOC } from '../provenance/private-retention';
import { AGENT_INBOX_SUBCOLLECTION } from './agent-inbox';

const PAGE_SIZE = 100;
const ROLLOUT_DELAY_MS = 10 * 60_000;

/** Populate the order index without replacing the authenticated event body or its identity. */
export async function advanceInboxOrderMigration(db: Firestore, now = Date.now()): Promise<void> {
  const raw = rawPrivateFirestore(db);
  const collection = raw.collection(PRIVATE_RETENTION_STATE_COLLECTION);
  const retentionRef = collection.doc(PRIVATE_RETENTION_STATE_DOC);
  if ((await retentionRef.get()).get(PRIVATE_INBOX_ORDER_VERSION) === 1) return;
  const progressRef = collection.doc('inbox-order-v1');
  await raw.runTransaction(async (tx) => {
    const [retention, progress] = await tx.getAll(retentionRef, progressRef);
    if (retention.get(PRIVATE_INBOX_ORDER_VERSION) === 1 || retention.get('opaque_records_complete') !== true) return;
    // Let requests started by the previous writer finish before beginning the ordered traversal.
    if (!progress.exists) {
      tx.create(progressRef, { start_after_ms: now + ROLLOUT_DELAY_MS });
      return;
    }
    if (now < progress.get('start_after_ms')) return;
    const cursor = progress.get('cursor');
    const base = raw.collectionGroup(AGENT_INBOX_SUBCOLLECTION).orderBy(FieldPath.documentId()).limit(PAGE_SIZE);
    const page = await tx.get(typeof cursor === 'string' ? base.startAfter(raw.doc(cursor)) : base);
    for (const doc of page.docs) {
      const path = doc.ref.parent.path;
      if (!isPrivateInboxCollection(path)) continue;
      const row = decodePrivateRecord(path, doc.id, doc.data(), db);
      if (doc.get('_provian_store') !== 1 || privateStorageId(path, row.id) !== doc.id
          || row.data.event_id !== row.id || !/^\d{15}_[0-9a-f]{12}$/.test(row.id)) {
        throw new Error('Cannot index an invalid inbox event');
      }
      if (doc.get(PRIVATE_INBOX_ORDER_FIELD) !== row.id) {
        tx.update(doc.ref, { [PRIVATE_INBOX_ORDER_FIELD]: row.id });
      }
    }
    if (page.size < PAGE_SIZE) {
      tx.update(retentionRef, { [PRIVATE_INBOX_ORDER_VERSION]: 1 });
      tx.delete(progressRef);
    } else {
      tx.update(progressRef, { cursor: page.docs[page.docs.length - 1].ref.path });
    }
  });
}
