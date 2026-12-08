/**
 * close-accrual-live-tails — close every open live tail in the accrual-time aggregates, once.
 *
 * WHY. The accrual read (`/v1/pvt/accrual`) and the Earn tab's per-agent projection used to fold an
 * identity's live act keys on every cache miss: time and reads grew with the identity's act volume.
 * Every change to an act's priced row now moves its identities' aggregates, so the projection can
 * live entirely in the stored sums. A role is CLOSED when its watermark is `LIVE_TAIL_CLOSED_MS`;
 * roles that had never counted an act close on their own the first time the writer loads them.
 * This script closes the rest.
 *
 * HOW, PER (identity, role). Read the aggregate and its `version`; fold the role's live tail exactly
 * as the read does (marked rows above the watermark, priced by `rowContribution`); for a beneficiary
 * role, also build the per-acting-identity beneficiary input the Earn read uses (every live act
 * naming the identity, plus every unsettled priced batch total naming it). Then, in a transaction,
 * re-read the aggregate: if its version moved, something changed an act this identity counts — start
 * that role again; otherwise add the tail to the frozen sums, set the per-actor input, and close the
 * watermark. Nothing about any act is stored; only the identity's aggregate changes.
 *
 * Usage (report only unless --apply):
 *   FIRESTORE_DATABASE_ID=relay GOOGLE_CLOUD_PROJECT=provian-ai RELAY_SIGNING_KEY=<existing runtime secret> \
 *     npx tsx scripts/close-accrual-live-tails.ts [--apply] [--identity=<id>]
 */

import {
  AGGREGATE_ROLES,
  ECONOMIC_AGGREGATE_COLLECTION,
  LIVE_TAIL_CLOSED_MS,
  isLiveTailClosed,
  parseAggregateDocument,
} from '../src/core/pvt/policy/economic-aggregate';
import { closeLiveTail, type CloseLiveTailOutcome } from '../src/core/pvt/policy/close-live-tails';
import { scriptDb } from './lib/script-db';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const only = process.argv.find((a) => a.startsWith('--identity='))?.slice('--identity='.length) ?? null;
  const db = scriptDb();
  const docs = only !== null ? [await db.collection(ECONOMIC_AGGREGATE_COLLECTION).doc(only).get()]
    : (await db.collection(ECONOMIC_AGGREGATE_COLLECTION).get()).docs;
  const tally: Record<CloseLiveTailOutcome, number> = { already_closed: 0, closed: 0, would_close: 0, contended: 0 };
  let neverCounted = 0;
  for (const doc of docs) {
    const parsed = doc.exists ? parseAggregateDocument(doc.id, doc.data()) : null;
    if (parsed === null) continue;
    for (const role of AGGREGATE_ROLES) {
      const agg = parsed.roles[role];
      // Never counted an act: nothing to fold; the writer closes it the first time it loads it.
      if (agg.frozen_through_ms < LIVE_TAIL_CLOSED_MS && isLiveTailClosed(agg)) { neverCounted += 1; continue; }
      const { outcome, fold } = await closeLiveTail(db, doc.id, role, { apply });
      tally[outcome] += 1;
      if (fold && fold.pes > 0) console.log(`  ${outcome} ${doc.id.slice(0, 18)}… ${role}: tail ${fold.pes} acts, ${fold.failures} unpriceable, ${Object.keys(fold.actorRated).length} acting identities`);
    }
  }
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'report', ...tally, never_counted: neverCounted }));
  if (tally.contended > 0) process.exit(1);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
