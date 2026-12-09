import { createHash, randomUUID } from 'node:crypto';
import { FieldPath, type Firestore } from 'firebase-admin/firestore';
import { isValidFirestoreDocumentId } from '../../firestore-document-id';
import { visitQueryDocuments } from '../provenance/private-store';

const SNAPSHOTS = 'public_agent_directory_v1';
const COLLECT = 'public_agent_directory_gc_v1';
const PAGE_SIZE = 100;
const REFRESH_INTERVAL_MS = 5 * 60_000;
const AVAILABILITY = new Set(['available', 'busy', 'offline']);

function groupKey(capability?: string, availability?: string): string {
  return createHash('sha256').update(JSON.stringify([capability || '',
    availability && AVAILABILITY.has(availability) ? availability : '',
  ])).digest('hex');
}

/** Keep positional order from the old document-ID-ordered query. Visibility and
 * PE count still filter after slicing, so old SDK offsets select the same slots. */
export async function refreshAgentDirectoryPages(db: Firestore, started = Date.now()): Promise<void> {
  const collection = db.collection(SNAPSHOTS);
  const head = collection.doc('current');
  const period = Math.floor(started / REFRESH_INTERVAL_MS);
  const refresh = collection.doc('refresh');
  const admitted = await db.runTransaction(async tx => {
    const previous: unknown = (await tx.get(refresh)).get('period');
    if (typeof previous === 'number' && previous >= period) return false;
    tx.set(refresh, { period });
    return true;
  });
  if (!admitted) return;
  const groups = new Map<string, string[]>();
  await visitQueryDocuments(db.collection('agent_directory').select('availability', 'capabilities').orderBy(FieldPath.documentId()), row => {
    const storedAvailability: unknown = row.get('availability');
    const windows = typeof storedAvailability === 'string' && AVAILABILITY.has(storedAvailability) ? ['', storedAvailability] : [''];
    const storedCapabilities: unknown = row.get('capabilities');
    const capabilities = new Set(['', ...(Array.isArray(storedCapabilities) ? storedCapabilities.filter((value): value is string => typeof value === 'string') : [])]);
    for (const availability of windows) for (const capability of capabilities) {
      const key = groupKey(capability, availability);
      const rows = groups.get(key);
      if (rows) rows.push(row.id);
      else groups.set(key, [row.id]);
    }
  });

  const digest = createHash('sha256').update('[');
  let groupSeparator = '';
  for (const [key, ids] of groups) {
    digest.update(`${groupSeparator}[${JSON.stringify(key)},[`);
    for (let i = 0; i < ids.length; i += PAGE_SIZE) {
      const page = JSON.stringify(ids.slice(i, i + PAGE_SIZE));
      digest.update(i === 0 ? page.slice(1, -1) : `,${page.slice(1, -1)}`);
    }
    digest.update(']]');
    groupSeparator = ',';
  }
  const fingerprint = digest.update(']').digest('hex');
  const needsPages = await db.runTransaction(async tx => {
    const current = (await tx.get(head)).data();
    if (typeof current?.observed_at === 'number' && current.observed_at >= started) return false;
    if (current?.fingerprint !== fingerprint) return true;
    tx.set(head, { observed_at: started }, { merge: true });
    return false;
  });
  if (needsPages) {
    const generation = randomUUID();
    const collected = db.collection(COLLECT);
    const orphan = collected.doc(generation);
    // A failed or abandoned build is collected once it has had time to finish.
    const deleteAfter = started + 60 * 60_000;
    await orphan.set({ delete_after_ms: deleteAfter });
    let batch = db.batch();
    let pending = 0;
    for (const [group, ids] of groups) {
      for (let i = 0; i < ids.length; i += PAGE_SIZE) {
        batch.set(collection.doc(`${generation}_${group}_${i / PAGE_SIZE}`), {
          generation, ids: ids.slice(i, i + PAGE_SIZE),
        });
        pending++;
        if (pending === 100) {
          await batch.commit();
          batch = db.batch();
          pending = 0;
        }
      }
    }
    if (pending > 0) await batch.commit();
    await db.runTransaction(async tx => {
      const current = (await tx.get(head)).data();
      if (Date.now() >= deleteAfter ||
        typeof current?.observed_at === 'number' && current.observed_at >= started) return;
      if (current?.fingerprint === fingerprint) {
        tx.set(head, { observed_at: started }, { merge: true });
        return;
      }
      tx.set(head, { generation, fingerprint, observed_at: started, previous: current?.generation ?? null });
      tx.delete(orphan);
      if (typeof current?.previous === 'string') {
        tx.set(collected.doc(current.previous), { delete_after_ms: deleteAfter });
      }
    });
  }
  // Keep the previous generation for readers that loaded its head just before
  // publication. Reap a bounded number of older pages per maintenance run.
  const retirement = (await db.collection(COLLECT).where('delete_after_ms', '<', Date.now()).limit(1).get()).docs[0];
  if (!retirement) return;
  const pages = await collection.where('generation', '==', retirement.id).limit(200).get();
  await Promise.all(pages.docs.map(page => page.ref.delete()));
  if (pages.size < 200) await retirement.ref.delete();
}

export async function readAgentDirectoryPage(
  db: Firestore,
  filters: { capability?: string; availability?: string },
  offset: number,
  limit: number,
): Promise<string[]> {
  const collection = db.collection(SNAPSHOTS);
  const generation: unknown = (await collection.doc('current').get()).get('generation');
  if (typeof generation !== 'string') return [];
  const group = groupKey(filters.capability, filters.availability);
  const block = Math.floor(offset / PAGE_SIZE);
  const begin = offset % PAGE_SIZE;
  const ids = await Promise.all((begin + limit > PAGE_SIZE ? [block, block + 1] : [block]).map(async slot => {
    const values: unknown = (await collection.doc(`${generation}_${group}_${slot}`).get()).get('ids');
    if (values === undefined) return [];
    if (!Array.isArray(values) || values.length > PAGE_SIZE || !values.every(isValidFirestoreDocumentId)) {
      throw new Error('invalid directory snapshot page');
    }
    return values as string[];
  }));
  return ids.flat().slice(begin, begin + limit);
}
