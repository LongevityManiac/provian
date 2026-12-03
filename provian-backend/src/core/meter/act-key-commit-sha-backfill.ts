/**
 * Gives every act key the top-level `commit_sha` its row names.
 *
 * Act keys sealed before the top-level field existed carry their commit only inside `row`, which
 * no index covers, so finding them by commit meant scanning every key (seconds per lookup, run
 * several times for each forge delivery). This writes the field onto each such key with the one
 * derivation the seal and a held act's release use (`actKeyCommitSha`), so every key is found by
 * the indexed query. It changes nothing else on a key and never overwrites a value already there.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { visitQueryDocuments } from '../provenance/private-store';
import { privateRetentionCollection } from '../provenance/private-retention';
import { METER_ACT_KEYS_COLLECTION } from './meter-store';
import { actKeyCommitSha } from './meter-act-key';

export interface ActKeyCommitShaBackfillResult {
  /** Act keys read. */
  scanned: number;
  /** Keys whose row names a commit but that had no top-level commit_sha (lifted, or to lift on a dry run). */
  missing: number;
  /** Keys written (0 on a dry run). */
  lifted: number;
  /** Keys whose top-level commit_sha differs from their row's: reported, never changed. */
  mismatched: string[];
}

export async function backfillActKeyCommitSha(
  db: Firestore,
  options: { readonly apply: boolean },
): Promise<ActKeyCommitShaBackfillResult> {
  const result: ActKeyCommitShaBackfillResult = { scanned: 0, missing: 0, lifted: 0, mismatched: [] };
  const keys = privateRetentionCollection(db, METER_ACT_KEYS_COLLECTION);
  const toLift: string[] = [];
  await visitQueryDocuments(keys, async (doc) => {
    result.scanned += 1;
    const data = doc.data() as Record<string, unknown>;
    const row = data.row;
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return;
    const sha = actKeyCommitSha(row as Record<string, unknown>);
    if (sha === null) return;
    const top = data.commit_sha;
    if (typeof top === 'string' && top.length > 0) {
      if (top !== sha) result.mismatched.push(doc.id);
      return;
    }
    result.missing += 1;
    toLift.push(doc.id);
  });
  if (!options.apply) return result;
  for (const id of toLift) {
    const ref = keys.doc(id);
    // Re-read inside a transaction: a key released or rewritten since the scan keeps what it has.
    const lifted = await db.runTransaction(async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists) return false;
      const data = snap.data() as Record<string, unknown>;
      const row = data.row;
      if (row === null || typeof row !== 'object' || Array.isArray(row)) return false;
      const sha = actKeyCommitSha(row as Record<string, unknown>);
      if (sha === null || (typeof data.commit_sha === 'string' && data.commit_sha.length > 0)) return false;
      txn.set(ref, { commit_sha: sha }, { merge: true });
      return true;
    });
    if (lifted) result.lifted += 1;
  }
  return result;
}
