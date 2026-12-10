import { createHash, randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type Firestore, type WriteBatch } from 'firebase-admin/firestore';
import { isPrivateFirestore, privateStorageId, rawPrivateFirestore } from '../provenance/private-store';
import type { HiddenAccounts } from './hidden-accounts';

const MEMBERSHIP = 'public_visibility_membership_v1';
const RETIREMENT = 'public_visibility_retirement_v1';
const RETIRE_AFTER_MS = 60 * 60_000;

function memberId(generation: string, id: string): string {
  return privateStorageId(MEMBERSHIP, JSON.stringify([generation, id]));
}

interface VisibilityObservation {
  readonly updatedAt: unknown;
  readonly invalidatedAt: unknown;
}

function sameFence(actual: unknown, observed: unknown): boolean {
  return actual === observed || (actual instanceof Timestamp && observed instanceof Timestamp && actual.isEqual(observed));
}

export async function observeHiddenAccountVisibility(db: Firestore): Promise<VisibilityObservation> {
  const collection = db.collection(MEMBERSHIP);
  const [current, fence] = await db.getAll(collection.doc('current'), collection.doc('visibility'));
  return { updatedAt: fence.get('updated_at'), invalidatedAt: current.get('invalidated_at') };
}

export async function hiddenAccountVisibilityRevision(db: Firestore): Promise<string | null> {
  const collection = db.collection(MEMBERSHIP);
  const [head, fence] = await db.getAll(collection.doc('current'), collection.doc('visibility'));
  const generation: unknown = head.get('generation');
  const at: unknown = fence.get('updated_at');
  if (typeof generation !== 'string' || head.get('invalidated_at') !== undefined || !sameFence(head.get('visibility_at'), at)) return null;
  if (at === undefined) return generation;
  return at instanceof Timestamp ? `${generation}:${at.seconds}.${at.nanoseconds}` : null;
}

/** Prepare the membership once for all public readers. Document ids carry only keyed hashes. */
export async function publishHiddenAccountMembership(db: Firestore, hidden: HiddenAccounts, started: number,
  observed: VisibilityObservation = { updatedAt: undefined, invalidatedAt: undefined }): Promise<void> {
  const collection = db.collection(MEMBERSHIP);
  const head = collection.doc('current');
  const visibility = collection.doc('visibility');
  const retirement = db.collection(RETIREMENT);
  const ids = [...hidden.ids].sort();
  const stamp = createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  const needsRows = await db.runTransaction(async tx => {
    const [headSnapshot, fence] = await Promise.all([tx.get(head), tx.get(visibility)]);
    const prior = headSnapshot.data();
    if (!sameFence(fence.get('updated_at'), observed.updatedAt) || !sameFence(prior?.invalidated_at, observed.invalidatedAt)
      || (prior?.observed_at ?? 0) >= started) return false;
    if (prior?.fingerprint !== stamp || prior?.invalidated_at !== undefined || !sameFence(prior?.visibility_at, observed.updatedAt)) return true;
    tx.set(head, { observed_at: started }, { merge: true });
    return false;
  });
  if (needsRows) {
    const generation = randomUUID();
    const deleteAfter = started + RETIRE_AFTER_MS;
    const orphan = retirement.doc(generation);
    await orphan.set({ delete_after_ms: deleteAfter });
    for (let i = 0; i < ids.length; i += 400) {
      const batch = db.batch();
      for (const id of ids.slice(i, i + 400)) batch.create(collection.doc(memberId(generation, id)), { generation });
      await batch.commit();
    }
    await db.runTransaction(async tx => {
      const [headSnapshot, fence] = await Promise.all([tx.get(head), tx.get(visibility)]);
      const prior = headSnapshot.data();
      if (!sameFence(fence.get('updated_at'), observed.updatedAt) || !sameFence(prior?.invalidated_at, observed.invalidatedAt)
        || (prior?.observed_at ?? 0) >= started || Date.now() >= deleteAfter) return;
      if (prior?.fingerprint === stamp && prior?.invalidated_at === undefined && sameFence(prior?.visibility_at, observed.updatedAt)) {
        tx.set(head, { observed_at: started }, { merge: true });
        return;
      }
      tx.set(head, { generation, fingerprint: stamp, observed_at: started, previous: prior?.generation ?? null,
        ...(observed.updatedAt === undefined ? {} : { visibility_at: observed.updatedAt }) });
      tx.delete(orphan);
      if (typeof prior?.previous === 'string') tx.set(retirement.doc(prior.previous), { delete_after_ms: deleteAfter });
    });
  }
  const discard = (await retirement.where('delete_after_ms', '<', started).limit(1).get()).docs[0];
  if (!discard) return;
  const rows = await collection.where('generation', '==', discard.id).limit(200).get();
  const cleanup = db.batch();
  for (const row of rows.docs) cleanup.delete(row.ref);
  if (rows.size < 200) cleanup.delete(discard.ref);
  await cleanup.commit();
}

export function invalidateHiddenAccountMembership(db: Firestore, batch: WriteBatch): void {
  const collection = db.collection(MEMBERSHIP);
  batch.set(collection.doc('current'), { invalidated_at: FieldValue.serverTimestamp() }, { merge: true });
  batch.set(collection.doc('visibility'), { updated_at: FieldValue.serverTimestamp() });
}

/** Check only the known ids on a response page. A deployment can prepare the view before switching readers. */
export async function readHiddenAccountMembership(
  db: Pick<Firestore, 'collection' | 'getAll'>, ids: readonly string[],
): Promise<HiddenAccounts | null> {
  if (!isPrivateFirestore(db)) return null;
  const requested = [...new Set(ids.filter(id => typeof id === 'string' && id.length > 0))];
  if (requested.length === 0) return { ids: new Set() };
  if (requested.length > 500) throw new Error('Public visibility page exceeds its limit');
  const raw = rawPrivateFirestore(db as Firestore);
  const collection = raw.collection(MEMBERSHIP);
  return raw.runTransaction(async tx => {
    const [head, fence] = await tx.getAll(collection.doc('current'), collection.doc('visibility'));
    if (head.get('invalidated_at') !== undefined || !sameFence(head.get('visibility_at'), fence.get('updated_at'))) {
      throw new Error('public_visibility_unavailable');
    }
    const generation: unknown = head.get('generation');
    if (typeof generation !== 'string') throw new Error('public_visibility_unavailable');
    const byRef = new Map(requested.map(id => [memberId(generation, id), id]));
    const snapshots = await tx.getAll(...[...byRef.keys()].map(key => collection.doc(key)));
    return { ids: new Set(snapshots.flatMap(doc => doc.exists && byRef.has(doc.id) ? [byRef.get(doc.id)!] : [])) };
  }, { readOnly: true });
}
