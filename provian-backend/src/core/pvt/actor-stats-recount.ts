import type { Firestore } from 'firebase-admin/firestore';
import { visitQueryDocuments } from '../provenance/private-store';
import { ACTOR_STATS_COLLECTION, coerceActorStats } from './actor-stats';

export interface RepeatPayerCounts {
  documents: number;
  with_payers: number;
  written: number;
  already_recounted: number;
  repeat_payers_before: number;
  repeat_payers_after: number;
  unresolved: number;
}

export async function recountRepeatPayers(db: Firestore, execute = false): Promise<RepeatPayerCounts> {
  const counts: RepeatPayerCounts = {
    documents: 0, with_payers: 0, written: 0, already_recounted: 0,
    repeat_payers_before: 0, repeat_payers_after: 0, unresolved: 0,
  };
  await visitQueryDocuments(db.collection(ACTOR_STATS_COLLECTION), async doc => {
    counts.documents++;
    const raw = doc.data();
    const initial = coerceActorStats(doc.id, raw);
    if (!Object.keys(initial.payers).length) return;

    // Only the final transaction attempt contributes counts. A live bump may
    // already have supplied the field or changed the evidence since the scan.
    const { stats, stored } = raw.payer_days !== undefined
      ? { stats: initial, stored: true }
      : await db.runTransaction(async txn => {
        const current = (await txn.get(doc.ref)).data();
        const stats = coerceActorStats(doc.id, current);
        const stored = current?.payer_days !== undefined;
        if (execute && !stored && Object.keys(stats.payers).length) {
          txn.update(doc.ref, { payer_days: stats.payer_days });
        }
        return { stats, stored };
      });
    if (!Object.keys(stats.payers).length) return;
    counts.with_payers++;
    if (stored) counts.already_recounted++;
    else if (execute) counts.written++;
    for (const [payer, n] of Object.entries(stats.payers)) {
      if (n >= 2) {
        counts.repeat_payers_before++;
        if (stats.payer_days[payer] === undefined) counts.unresolved++;
      }
      if (stats.payer_days[payer] === 'repeat') counts.repeat_payers_after++;
    }
  });
  return counts;
}
