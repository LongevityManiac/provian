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

/** Prepare the membership once for all public readers. Document ids carry only keyed hashes. */
export async function publishHiddenAccountMembership(db: Firestore, hidden: HiddenAccounts, started: number): Promise<void> {
  const collection = db.collection(MEMBERSHIP);
  const head = collection.doc('current');
  const retirement = db.collection(RETIREMENT);
  const ids = [...hidden.ids].sort();
  const stamp = createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  const existing = (await head.get()).data();
  if (existing?.fingerprint !== stamp || existing?.invalidated_at !== undefined) {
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
      const prior = (await tx.get(head)).data();
      const invalidatedAt = prior?.invalidated_at instanceof Timestamp ? prior.invalidated_at.toMillis() : null;
      if (prior?.observed_at > started || invalidatedAt !== null && invalidatedAt >= started || Date.now() >= deleteAfter) return;
      if (prior?.fingerprint === stamp && invalidatedAt === null) return;
      tx.set(head, { generation, fingerprint: stamp, observed_at: started, previous: prior?.generation ?? null });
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
  batch.set(db.collection(MEMBERSHIP).doc('current'), { invalidated_at: FieldValue.serverTimestamp() }, { merge: true });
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
    const head = await tx.get(collection.doc('current'));
    if (head.get('invalidated_at') !== undefined) throw new Error('public_visibility_unavailable');
    const generation: unknown = head.get('generation');
    if (typeof generation !== 'string') return null;
    const byRef = new Map(requested.map(id => [memberId(generation, id), id]));
    const snapshots = await tx.getAll(...[...byRef.keys()].map(key => collection.doc(key)));
    return { ids: new Set(snapshots.flatMap(doc => doc.exists && byRef.has(doc.id) ? [byRef.get(doc.id)!] : [])) };
  }, { readOnly: true });
}
