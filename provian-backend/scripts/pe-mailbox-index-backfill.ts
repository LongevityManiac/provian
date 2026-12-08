/**
 * One-time backfill of the mailbox index (`pe_mailbox_index_v1`) for pages written before the
 * relay kept it, then mark the index complete so lists read through it.
 *
 * Run it after a relay that maintains the index is serving. Each page is handled in its own
 * transaction that re-reads the page and its index entry: a page that already has an entry (the
 * relay wrote it, or an earlier run did) is left alone; a page with none gets its entry and its
 * items added to the head's `waiting`. Nothing is deleted and no count is overwritten, so the run is
 * safe beside live stages and acknowledgements, and re-running it adds nothing.
 *
 *   npx ts-node scripts/pe-mailbox-index-backfill.ts            # dry run: counts only
 *   npx ts-node scripts/pe-mailbox-index-backfill.ts --execute  # add missing entries, then mark complete
 *
 * Needs FIRESTORE_DATABASE_ID=relay. Prints counts only, never a recipient, page id or box.
 */
import { execFileSync } from 'child_process';
import { scriptDb } from './lib/script-db';
import { visitQueryDocuments } from '../src/core/provenance/private-store';
import { PE_MAILBOX_COLLECTION } from '../src/core/meter/meter-store';
import {
  PE_MAILBOX_INDEX_STATE,
  backfillMailboxIndexPage,
  readMailboxPage,
} from '../src/core/meter/pe-mailbox';

async function main(): Promise<void> {
  const execute = process.argv.includes('--execute');
  process.env.RELAY_SIGNING_KEY ??= execFileSync('gcloud',
    ['secrets', 'versions', 'access', 'latest', '--secret=relay-signing-key', '--project=provian-ai'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const db = scriptDb();

  const pageIds: string[] = [];
  let unreadable = 0;
  await visitQueryDocuments(db.collection(PE_MAILBOX_COLLECTION), (doc) => {
    const read = readMailboxPage(doc.id, doc.data());
    if (read === null) { unreadable += 1; return; }
    pageIds.push(read.page.id);
  });
  if (execute && unreadable > 0) {
    throw new Error(`mailbox index cutover refused: ${unreadable} unreadable pages`);
  }

  const outcomes = { added: 0, already_indexed: 0, gone: 0 };
  let itemsAdded = 0;
  for (const pageId of pageIds) {
    const result = await backfillMailboxIndexPage(db, pageId, { apply: execute });
    outcomes[result.kind] += 1;
    if (result.kind === 'added') itemsAdded += result.items;
  }

  if (execute) {
    await db.collection(PE_MAILBOX_INDEX_STATE.collection).doc(PE_MAILBOX_INDEX_STATE.doc)
      .set({ complete: true, completed_at_ms: Date.now(), pages: pageIds.length });
  }
  console.log(JSON.stringify({
    schema: 'provian.pe-mailbox-index-backfill.v2', execute, pages: pageIds.length, unreadable,
    ...outcomes, items_added: itemsAdded,
  }));
  await db.terminate();
}

void main().catch((e) => { console.error(e instanceof Error ? e.message : 'pe mailbox index backfill failed'); process.exitCode = 1; });
