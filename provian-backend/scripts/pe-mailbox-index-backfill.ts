/**
 * One-time backfill of the mailbox index (`pe_mailbox_index_v1`) and each head's `waiting` count
 * from the pages that exist now, then mark the index complete so lists read through it.
 *
 * Run it after a relay that maintains the index is serving: from then on every stage and
 * acknowledgement keeps the index itself, and this run only has to cover pages written earlier.
 * Re-running is safe: entries are rewritten from the pages, entries without a page are removed and
 * each `waiting` is set to the exact count.
 *
 *   npx ts-node scripts/pe-mailbox-index-backfill.ts            # dry run: counts only
 *   npx ts-node scripts/pe-mailbox-index-backfill.ts --execute  # write the index, then mark it complete
 *
 * Needs FIRESTORE_DATABASE_ID=relay. Prints counts only, never a recipient, page id or box.
 */
import { execFileSync } from 'child_process';
import { scriptDb } from './lib/script-db';
import { visitQueryDocuments } from '../src/core/provenance/private-store';
import { PE_MAILBOX_COLLECTION } from '../src/core/meter/meter-store';
import {
  PE_MAILBOX_HEADS,
  PE_MAILBOX_INDEX,
  PE_MAILBOX_INDEX_STATE,
  mailboxIndexKey,
  readMailboxPage,
} from '../src/core/meter/pe-mailbox';
import { createHmac } from 'crypto';
import { privateRetentionKey } from '../src/core/provenance/private-retention';

interface Entry { readonly pageId: string; readonly createdAtMs: number; readonly items: number }

function headId(recipient: string): string {
  return createHmac('sha256', privateRetentionKey()).update('meter-mailbox-head:v1\0' + recipient).digest('hex');
}

async function main(): Promise<void> {
  const execute = process.argv.includes('--execute');
  process.env.RELAY_SIGNING_KEY ??= execFileSync('gcloud',
    ['secrets', 'versions', 'access', 'latest', '--secret=relay-signing-key', '--project=provian-ai'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const db = scriptDb();

  const byRecipient = new Map<string, Entry[]>();
  let pages = 0;
  let unreadable = 0;
  await visitQueryDocuments(db.collection(PE_MAILBOX_COLLECTION), (doc) => {
    const read = readMailboxPage(doc.id, doc.data());
    if (read === null) { unreadable += 1; return; }
    pages += 1;
    const list = byRecipient.get(read.page.to) ?? [];
    list.push({ pageId: read.page.id, createdAtMs: read.page.created_at_ms, items: read.page.items.length });
    byRecipient.set(read.page.to, list);
  });

  let entriesWritten = 0;
  let entriesRemoved = 0;
  let itemsTotal = 0;
  for (const [recipient, entries] of byRecipient) {
    const index = db.collection(PE_MAILBOX_INDEX).doc(headId(recipient)).collection('pages');
    const wanted = new Map(entries.map((e) => [mailboxIndexKey(e.createdAtMs, e.pageId), e]));
    const existing = await index.get();
    const waiting = entries.reduce((t, e) => t + e.items, 0);
    itemsTotal += waiting;
    const removals = existing.docs.filter((d) => !wanted.has(d.id));
    entriesRemoved += removals.length;
    entriesWritten += wanted.size;
    if (!execute) continue;
    const writes: Array<(b: FirebaseFirestore.WriteBatch) => void> = [
      ...[...wanted].map(([key, e]) => (b: FirebaseFirestore.WriteBatch) => b.set(index.doc(key),
        { page_id: e.pageId, created_at_ms: e.createdAtMs, items: e.items })),
      ...removals.map((d) => (b: FirebaseFirestore.WriteBatch) => b.delete(d.ref)),
    ];
    for (let i = 0; i < writes.length; i += 400) {
      const batch = db.batch();
      for (const w of writes.slice(i, i + 400)) w(batch);
      await batch.commit();
    }
    await db.collection(PE_MAILBOX_HEADS).doc(headId(recipient)).set({ waiting }, { merge: true });
  }

  // Heads whose pages are all gone count zero (an older relay acknowledged them without the index).
  let headsZeroed = 0;
  const heads = await db.collection(PE_MAILBOX_HEADS).get();
  const indexed = new Set([...byRecipient.keys()].map(headId));
  for (const head of heads.docs) {
    if (indexed.has(head.id) || head.data().waiting === 0) continue;
    headsZeroed += 1;
    if (execute) await head.ref.set({ waiting: 0 }, { merge: true });
  }

  if (execute) {
    await db.collection(PE_MAILBOX_INDEX_STATE.collection).doc(PE_MAILBOX_INDEX_STATE.doc)
      .set({ complete: true, completed_at_ms: Date.now(), pages, recipients: byRecipient.size });
  }
  console.log(JSON.stringify({
    schema: 'provian.pe-mailbox-index-backfill.v1', execute, pages, unreadable, recipients: byRecipient.size,
    items: itemsTotal, entries_written: entriesWritten, entries_removed: entriesRemoved, heads_zeroed: headsZeroed,
  }));
  await db.terminate();
}

void main().catch((e) => { console.error(e instanceof Error ? e.message : 'pe mailbox index backfill failed'); process.exitCode = 1; });
