/**
 * PE METER mailbox — one page per (batch, recipient), never one document per act.
 *
 * Each guard ships with its RED control beside a positive twin:
 *   - a foreign recipient cannot acknowledge another's item (the page stays whole), the owner can;
 *   - a partially acknowledged page keeps the rest under the same ids; the last ack deletes it;
 *   - a pre-page item document (one per act) lists and acknowledges by its old id, and an id of
 *     the wrong shape for its document (a bare page id, a `.n` on a legacy doc) drops nothing;
 *   - a cursor walk across page boundaries (with and without acks between pages) returns every
 *     item exactly once, in order — counted over a non-empty population.
 */

import { beforeAll, describe, expect, it } from '@jest/globals';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore, type FakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { expireAt, METER_BATCHES_COLLECTION, PE_MAILBOX_COLLECTION, PE_MAILBOX_LIFETIME_MS, relayDeviceId } from './meter-store';
import type { SealedCopy } from './meter-wire';
import {
  MAILBOX_PAGE_BOX_BUDGET,
  ackMailbox,
  listMailbox,
  mailboxItemId,
  mailboxPageId,
  PE_MAILBOX_HEADS,
  PE_MAILBOX_INDEX,
  PE_MAILBOX_INDEX_STATE,
  PE_AGENT_MAILBOX_COLLECTION,
  PE_MAILBOX_EXPIRIES,
  backfillMailboxIndexPage,
  indexMailboxPageInTxn,
  moveLegacyAgentMail,
  peekMailbox,
  recordMobileMailboxRead,
  stageSealedCopies,
  sweepExpiredAgentMailbox,
  type MailboxItem,
} from './pe-mailbox';

const DB = (fake: FakeFirestore) => fake as unknown as Firestore;
const isFake = (db: FakeFirestore | Firestore): db is FakeFirestore => (db as { store?: unknown }).store instanceof Map;
const asDb = (db: FakeFirestore | Firestore): Firestore => (isFake(db) ? DB(db) : db);
const T0 = Date.now() - 60_000;
const HUMAN = 'human:user_frank';
const OTHER = 'human:user_mallory';

describe('mailbox retention', () => {
  function indexedMailbox(): FakeFirestore {
    const fake = createFakeFirestore();
    fake.store.set(`${PE_MAILBOX_INDEX_STATE.collection}/${PE_MAILBOX_INDEX_STATE.doc}`, { complete: true });
    return fake;
  }

  function agentCopy(fake: FakeFirestore, batchHash: string, nowMs: number, agentTransit: 'initial' | 'redelivery' = 'initial') {
    return stageSealedCopies(DB(fake), {
      batchHash, deviceId: 'device-agent', actorId: 'agent-atlas', sealed: copies(batchHash, 2),
      resolveRecipient: () => HUMAN, nowMs, agentTransit,
    });
  }

  it('accepts durable receipt for all senders but refuses another recipient', async () => {
    const fake = indexedMailbox();
    const db = DB(fake);
    await agentCopy(fake, 'agent-copy', T0);
    await stage(fake, 'regular-copy', copies('regular', 1), T0);
    const chunk = await listMailbox(db, HUMAN, { limit: 500, nowMs: T0, receiptDownload: true });
    expect(chunk.items.map(({ agent_transit }) => agent_transit)).toEqual([true, true, true]);
    const ids = chunk.items.map(item => item.id);
    expect(await ackMailbox(db, OTHER, ids)).toBe(0);
    expect(await ackMailbox(db, HUMAN, ids)).toBe(3);
    expect(await ackMailbox(db, HUMAN, ids)).toBe(0);
    expect((await listMailbox(db, HUMAN, { limit: 500, nowMs: T0 })).waiting).toBe(0);
  });

  it('refuses a stale sender when the recipient is deleted or the link ends', async () => {
    const fake = indexedMailbox();
    const db = DB(fake);
    const input = {
      batchHash: 'recipient-check', deviceId: 'device-agent', actorId: 'agent-atlas', sealed: copies('linked', 1),
      resolveRecipient: () => HUMAN, nowMs: T0, agentTransit: 'initial' as const,
      requireLiveHuman: true, linkedAgentWalletId: 'atlas-wallet',
    };
    fake.store.set('agent_wallets/atlas-wallet', { linked_human_user_id: 'user_frank' });
    expect((await stageSealedCopies(db, input)).pending).toBe(0);
    fake.store.set('auth_secrets/user_frank', { account_deletion_pending: true });
    expect((await stageSealedCopies(db, input)).pending).toBe(0);
    fake.store.set('auth_secrets/user_frank', { account_deletion_pending: false });
    fake.store.set('agent_wallets/atlas-wallet', { linked_human_user_id: 'user_mallory' });
    expect((await stageSealedCopies(db, input)).pending).toBe(0);
    fake.store.set('agent_wallets/atlas-wallet', { linked_human_user_id: 'user_frank' });
    expect((await stageSealedCopies(db, input)).pending).toBe(1);
  });

  it('keeps a settled batch receipt until its last waiting page on either shelf is acknowledged', async () => {
    const fake = indexedMailbox();
    const db = DB(fake);
    const batch = 'batch-with-two-recipients';
    await agentCopy(fake, batch, T0);
    await stage(fake, batch, copies('other-recipient', 1), T0, OTHER);
    const receipt = `${METER_BATCHES_COLLECTION}/${batch}`;
    fake.store.set(receipt, { per_batch_pricing: true, anchored: true, settlement_complete: true, expire_at: null });

    const agent = await listMailbox(db, HUMAN, { limit: 100, nowMs: T0 });
    expect(await ackMailbox(db, HUMAN, [agent.items[0].id], true)).toBe(1);
    expect(fake.store.get(receipt)?.expire_at).toBeNull();
    expect(await ackMailbox(db, HUMAN, [agent.items[1].id], true)).toBe(1);
    expect(fake.store.get(receipt)?.expire_at).toBeNull();

    const other = await listMailbox(db, OTHER, { limit: 100, nowMs: T0 });
    expect(await ackMailbox(db, OTHER, [other.items[0].id])).toBe(1);
    expect(fake.store.get(receipt)?.expire_at).toEqual(expect.anything());
  });

  it('resumes after the last downloaded record using a bounded cursor', async () => {
    const fake = indexedMailbox();
    const db = DB(fake);
    await stage(fake, 'already-read', copies('old', 3), T0);
    const first = await listMailbox(db, HUMAN, { limit: 500, nowMs: T0, receiptDownload: true });
    expect(first.items).toHaveLength(3);
    expect(first.next).toBeNull();
    expect(first.resume).toEqual(expect.any(String));
    await agentCopy(fake, 'new-agent-page', T0 + 1);
    const later = await listMailbox(db, HUMAN, { limit: 500, nowMs: T0 + 1, receiptDownload: true, afterId: first.resume });
    expect(later.items.map(({ batch_hash }) => batch_hash)).toEqual(['new-agent-page', 'new-agent-page']);
    expect((await listMailbox(db, HUMAN, { limit: 100, nowMs: T0 + 1 })).items).toHaveLength(5);
  });

  it('can drain verified agent copies before older relay-authored copies without losing either shelf', async () => {
    const fake = indexedMailbox();
    const db = DB(fake);
    await stage(fake, 'older-relay-copy', copies('relay', 3), T0);
    await agentCopy(fake, 'agent-batch-1', T0 + 1);
    await agentCopy(fake, 'agent-batch-2', T0 + 2);
    const opts = { limit: 2, nowMs: T0 + 2, receiptDownload: true, verifiedAgentCopiesOnly: true };
    const head = await listMailbox(db, HUMAN, opts);
    expect(head.items.map(item => item.batch_hash)).toEqual(['agent-batch-1', 'agent-batch-1']);
    expect(await ackMailbox(db, HUMAN, head.items.map(item => item.id), true)).toBe(2);
    const next = await listMailbox(db, HUMAN, { ...opts, afterId: head.next });
    expect(next.items.map(item => item.batch_hash)).toEqual(['agent-batch-2', 'agent-batch-2']);
    expect(next.next).toBeNull();
    expect(await ackMailbox(db, HUMAN, next.items.map(item => item.id), true)).toBe(2);
    const rest = await listMailbox(db, HUMAN, { limit: 500, nowMs: T0 + 2, receiptDownload: true });
    expect(rest.items.map(item => item.batch_hash)).toEqual(Array(3).fill('older-relay-copy'));
    expect(await ackMailbox(db, HUMAN, rest.items.map(item => item.id), true)).toBe(0);
  });

  it('does not extend retention on retries, defers replay while absent, and redelivers only missing items after return', async () => {
    const fake = indexedMailbox();
    const db = DB(fake);
    const expiry = T0 + PE_MAILBOX_LIFETIME_MS;
    const batch = 'linked-observer-batch';
    const pageId = mailboxPageId(batch, HUMAN, 0);
    const agentPath = `${PE_AGENT_MAILBOX_COLLECTION}/${pageId}`;
    const pending = await agentCopy(fake, batch, T0);
    expect(pending).toEqual({ staged: 2, refused: 0, pending: 2 });
    await stageSealedCopies(db, {
      batchHash: 'relay-batch', deviceId: 'relay:user_frank', actorId: 'user_frank', sealed: copies('relay', 2),
      resolveRecipient: () => HUMAN, nowMs: T0,
    });
    const before = await listMailbox(db, HUMAN, { limit: 100, nowMs: expiry - 1 });
    const agentItems = before.items.filter(item => item.batch_hash === batch);
    expect(agentItems).toHaveLength(2);
    expect(await ackMailbox(db, HUMAN, [agentItems[0].id])).toBe(1);
    expect((await agentCopy(fake, batch, expiry - 1, 'redelivery')).pending).toBe(1);
    expect(fake.store.get(agentPath)?.agent_expires_at_ms).toBe(expiry);
    expect((await listMailbox(db, HUMAN, { limit: 100, nowMs: expiry })).items.map(item => item.batch_hash))
      .toEqual([]);

    expect(await sweepExpiredAgentMailbox(db, expiry)).toEqual({ removed: 2, more: false });
    expect(fake.store.has(agentPath)).toBe(false);
    expect(fake.store.has(`${PE_MAILBOX_EXPIRIES}/${pageId}`)).toBe(false);
    expect(await agentCopy(fake, batch, expiry + 100, 'redelivery')).toMatchObject({ pending: 1, waitingForPhone: true });
    expect(fake.store.has(agentPath)).toBe(false);

    await recordMobileMailboxRead(db, HUMAN, expiry + 200);
    expect((await agentCopy(fake, batch, expiry + 201, 'redelivery')).pending).toBe(1);
    expect(fake.store.get(agentPath)?.agent_expires_at_ms).toBe(expiry + 201 + PE_MAILBOX_LIFETIME_MS);
    const refilled = await listMailbox(db, HUMAN, { limit: 100, nowMs: expiry + 201 });
    expect(refilled.items.filter(item => item.batch_hash === batch).map(item => item.id)).toEqual([agentItems[1].id]);
    expect(refilled.waiting).toBe(1);
  });

  it.each([true, false])('stops adding every kind of copy once a phone is absent for 30 days (prior phone read: %p)', async (priorRead) => {
    const fake = indexedMailbox();
    const db = DB(fake);
    if (priorRead) await recordMobileMailboxRead(db, HUMAN, T0);
    await agentCopy(fake, 'first-agent-page', T0);
    const away = T0 + PE_MAILBOX_LIFETIME_MS;
    expect(await sweepExpiredAgentMailbox(db, away)).toEqual({ removed: 1, more: false });
    const newer = 'new-batch-while-phone-away';
    const pageId = mailboxPageId(newer, HUMAN, 0);
    expect(await agentCopy(fake, newer, away)).toMatchObject({ pending: 2, waitingForPhone: true });
    expect(fake.store.has(`${PE_AGENT_MAILBOX_COLLECTION}/${pageId}`)).toBe(false);
    await stage(fake, 'relay-while-phone-away', copies('relay-away', 1), away);
    expect((await listMailbox(db, HUMAN, { limit: 100, nowMs: away })).items.map(item => item.batch_hash))
      .toEqual([]);
    await recordMobileMailboxRead(db, HUMAN, away + 1);
    expect(await agentCopy(fake, newer, away + 2, 'redelivery')).toMatchObject({ pending: 2 });
    expect(fake.store.get(`${PE_AGENT_MAILBOX_COLLECTION}/${pageId}`)?.agent_expires_at_ms)
      .toBe(away + 2 + PE_MAILBOX_LIFETIME_MS);
    await stage(fake, 'relay-after-return', copies('relay-back', 1), away + 2);
    expect((await listMailbox(db, HUMAN, { limit: 100, nowMs: away + 2 })).items.map(item => item.batch_hash))
      .toContain('relay-after-return');
  });

  it('clears expiry metadata if native TTL already removed the page', async () => {
    const fake = indexedMailbox();
    await agentCopy(fake, 'expired-in-storage', T0);
    fake.store.delete(`${PE_AGENT_MAILBOX_COLLECTION}/${mailboxPageId('expired-in-storage', HUMAN, 0)}`);
    expect(await sweepExpiredAgentMailbox(DB(fake), T0 + PE_MAILBOX_LIFETIME_MS)).toEqual({ removed: 1, more: false });
    const head = [...fake.store.entries()].find(([path]) => path.startsWith(`${PE_MAILBOX_HEADS}/`));
    expect(head?.[1].waiting).toBe(0);
  });

  it('expires already waiting Mac and relay pages at their original deadlines, and only the Mac can resend', async () => {
    const fake = indexedMailbox();
    const db = DB(fake);
    const mac = 'verified-legacy-mac-page';
    const relay = 'relay-written-page';
    const expiry = T0 + PE_MAILBOX_LIFETIME_MS;
    const put = (batchHash: string, deviceId: string, nowMs = T0, agentTransit?: 'redelivery') => stageSealedCopies(db, {
      batchHash, deviceId, actorId: 'user_frank', sealed: copies(batchHash, 2), resolveRecipient: () => HUMAN,
      nowMs, agentTransit, ...(batchHash === relay ? { authoredAtMs: T0 } : { personalObserver: 'personal_mac' }),
    });
    await put(mac, 'device-mac');
    await put(relay, relayDeviceId('user_frank'));
    for (const batch of [mac, relay]) {
      const pageId = mailboxPageId(batch, HUMAN, 0);
      const path = `${PE_MAILBOX_COLLECTION}/${pageId}`;
      delete fake.store.get(path)?.agent_expires_at_ms;
      delete fake.store.get(path)?.expire_at;
      fake.store.delete(`${PE_MAILBOX_EXPIRIES}/${pageId}`);
    }
    fake.store.set('devices/device-mac', { owner_type: 'human', owner_user_id: 'user_frank', device_type: 'coding_workstation', platform: 'darwin' });
    fake.store.set(`meter_batches_v1/${mac}`, {
      device_id: 'device-mac', actor_id: 'user_frank', transit_digest: 'accepted', transit_recipients: { owner: HUMAN },
    });
    expect(await moveLegacyAgentMail(db)).toBe(2);
    expect(await moveLegacyAgentMail(db)).toBe(0);
    const macId = mailboxPageId(mac, HUMAN, 0);
    const relayId = mailboxPageId(relay, HUMAN, 0);
    expect(fake.store.has(`${PE_MAILBOX_COLLECTION}/${macId}`)).toBe(false);
    expect(fake.store.get(`${PE_AGENT_MAILBOX_COLLECTION}/${macId}`)?.agent_expires_at_ms).toBe(expiry);
    expect(fake.store.get(`${PE_MAILBOX_COLLECTION}/${relayId}`)?.agent_expires_at_ms).toBe(expiry);
    expect((await listMailbox(db, HUMAN, { limit: 10, nowMs: expiry - 1 })).items).toHaveLength(4);
    expect((await listMailbox(db, HUMAN, { limit: 10, nowMs: expiry })).items).toHaveLength(0);
    expect(await sweepExpiredAgentMailbox(db, expiry)).toEqual({ removed: 2, more: false });
    await recordMobileMailboxRead(db, HUMAN, expiry + 1);
    expect((await put(relay, relayDeviceId('user_frank'), expiry + 2)).pending).toBe(0);
    expect((await put(mac, 'device-mac', expiry + 2, 'redelivery')).pending).toBe(2);
    expect((await listMailbox(db, HUMAN, { limit: 10, nowMs: expiry + 2 })).items.map(item => item.batch_hash)).toEqual([mac, mac]);
  });

  it('serves the requested sealed representation under the same item ID and acknowledges both', async () => {
    const fake = indexedMailbox();
    const db = DB(fake);
    await stageSealedCopies(db, {
      batchHash: 'compact-mailbox-fixture', deviceId: 'device-agent', actorId: 'agent-atlas',
      sealed: copies('compact', 2).map(copy => ({ ...copy, compressed_box: 'smaller' })),
      resolveRecipient: () => HUMAN, nowMs: T0, agentTransit: 'initial',
    });
    const older = await listMailbox(db, HUMAN, { limit: 100, nowMs: T0 });
    const newer = await listMailbox(db, HUMAN, { limit: 100, nowMs: T0, acceptCompressed: true });
    expect(older.items[0].box).toBe(copies('compact', 2)[0].box);
    expect(newer.items[0]).toEqual({ ...older.items[0], box: 'smaller', box_codec: 'deflate-raw' });
    expect(await ackMailbox(db, HUMAN, [newer.items[0].id])).toBe(1);
    const remainder = await listMailbox(db, HUMAN, { limit: 100, nowMs: T0, acceptCompressed: true });
    expect(remainder.items).toEqual([newer.items[1]]);
  });

  it('keeps the index when a verified observer moves a page during a list', async () => {
    const fake = indexedMailbox();
    const db = DB(fake);
    const batchHash = 'legacy-observer-batch';
    await stageSealedCopies(db, {
      batchHash, deviceId: 'device-agent', actorId: 'agent-atlas', sealed: copies(batchHash, 2),
      resolveRecipient: () => HUMAN, nowMs: T0,
    });
    const getAll = fake.getAll.bind(fake);
    fake.getAll = async (...refs) => {
      fake.getAll = getAll;
      await agentCopy(fake, batchHash, T0 + 1, 'redelivery');
      return getAll(...refs);
    };
    await listMailbox(db, HUMAN, { limit: 100, nowMs: T0 + 2 });
    const available = await listMailbox(db, HUMAN, { limit: 100, nowMs: T0 + 2 });
    expect(available.items.map(item => item.batch_hash)).toEqual([batchHash, batchHash]);
    expect(available.waiting).toBe(2);
  });
});

function copies(prefix: string, count: number, boxSize = 64): SealedCopy[] {
  return Array.from({ length: count }, (_, i) => ({
    to: 'linked_human',
    pe_id: `${prefix}_pe_${i}`,
    box: `${prefix}${i}`.padEnd(boxSize, 'x'),
  }));
}

async function stage(fake: FakeFirestore | Firestore, batchHash: string, sealed: SealedCopy[], nowMs: number, to = HUMAN) {
  return stageSealedCopies(asDb(fake), {
    batchHash,
    deviceId: 'dev_atlas',
    actorId: 'agent_atlas',
    sealed,
    resolveRecipient: (alias) => (alias === 'linked_human' ? to : null),
    nowMs,
  });
}

function mailboxDocs(fake: FakeFirestore): [string, Record<string, unknown>][] {
  return [...fake.store.entries()].filter(([k]) => k.startsWith(`${PE_MAILBOX_COLLECTION}/`));
}

/** Which list path the suite runs: the page scan, or the index (as after the one-time backfill). */
let MODE: 'scan' | 'indexed' = 'scan';

/** A fresh database for the current mode: the indexed mode marks the index complete, as the backfill does. */
function fresh(): FakeFirestore {
  const fake = createFakeFirestore();
  if (MODE === 'indexed') {
    fake.store.set(`${PE_MAILBOX_INDEX_STATE.collection}/${PE_MAILBOX_INDEX_STATE.doc}`, { complete: true });
  }
  return fake;
}

async function seedLegacy(fake: FakeFirestore | Firestore, batchHash: string, peId: string, to: string, createdAtMs: number): Promise<string> {
  const id = mailboxItemId(batchHash, peId, to);
  const db = asDb(fake);
  await db.runTransaction(async (txn) => {
    txn.set(db.collection(PE_MAILBOX_COLLECTION).doc(id), {
      id, to, pe_id: peId, box: `legacy_box_${peId}`, from_device: 'dev_old', from_actor: 'agent_atlas',
      batch_hash: batchHash, created_at_ms: createdAtMs, expire_at: expireAt(createdAtMs + PE_MAILBOX_LIFETIME_MS),
    });
    // A page from before the index is listed after the backfill, which writes its entry and count.
    if (MODE === 'indexed') {
      indexMailboxPageInTxn(txn, db, { recipient: to, pageId: id, createdAtMs, items: 1 }, null, { bumpVersion: false });
    }
  });
  return id;
}

async function walk(fake: FakeFirestore | Firestore, recipient: string, limit: number, ackEach: boolean): Promise<MailboxItem[]> {
  const seen: MailboxItem[] = [];
  let after: string | null = null;
  for (let call = 0; call < 200; call += 1) {
    const got = await listMailbox(asDb(fake), recipient, { limit, afterId: after });
    seen.push(...got.items);
    if (ackEach && got.items.length > 0) {
      expect(await ackMailbox(asDb(fake), recipient, got.items.map((i) => i.id))).toBe(got.items.length);
    }
    if (got.next === null) return seen;
    after = got.next;
  }
  throw new Error('cursor walk did not terminate');
}

describe.each(['scan', 'indexed'] as const)('pe mailbox: one page per batch and recipient (%s list)', (mode) => {
  beforeAll(() => { MODE = mode; });

  it('keeps the original deadline on retries and never resurrects acknowledged copies', async () => {
    const fake = fresh();
    const sealed = copies('resend', 3);
    await stage(fake, 'resend-batch', sealed, T0);
    expect(mailboxDocs(fake)[0][1].expire_at).toEqual(expireAt(T0 + PE_MAILBOX_LIFETIME_MS));
    let items = (await listMailbox(DB(fake), HUMAN, { limit: 100 })).items;
    expect(await ackMailbox(DB(fake), HUMAN, [items[0].id])).toBe(1);
    expect((await stage(fake, 'resend-batch', sealed, T0 + 1)).pending).toBe(2);
    items = (await listMailbox(DB(fake), HUMAN, { limit: 100 })).items;
    expect(items.map(i => i.pe_id)).toEqual(sealed.slice(1).map(s => s.pe_id));
    expect(await ackMailbox(DB(fake), HUMAN, items.map(i => i.id))).toBe(2);
    expect((await stage(fake, 'resend-batch', sealed, T0 + 2)).pending).toBe(0);
    expect(mailboxDocs(fake)).toHaveLength(0);
    expect(JSON.stringify([...fake.store.values()])).not.toContain(sealed[0].box);
  });
  it('stages a batch to one recipient as ONE document and lists its items in order', async () => {
    const fake = fresh();
    const sealed = copies('b1', 8);
    const result = await stage(fake, 'batch_1', [...sealed, { to: 'stranger', pe_id: 'b1_pe_0', box: 'nope' }], T0);
    expect(result).toEqual({ staged: 8, refused: 1, pending: 8 });
    const docs = mailboxDocs(fake);
    expect(docs).toHaveLength(1);
    const pageId = mailboxPageId('batch_1', HUMAN, 0);
    expect(docs[0][0]).toBe(`${PE_MAILBOX_COLLECTION}/${pageId}`);
    expect(docs[0][1]).toMatchObject({ id: pageId, to: HUMAN, from_actor: 'agent_atlas', from_device: 'dev_atlas', batch_hash: 'batch_1', created_at_ms: T0 });

    const got = await listMailbox(DB(fake), HUMAN, { limit: 100 });
    expect(got.next).toBeNull();
    expect(got.items.map((i) => i.pe_id)).toEqual(sealed.map((s) => s.pe_id));
    expect(got.items.map((i) => i.box)).toEqual(sealed.map((s) => s.box));
    expect(got.items.map((i) => i.id)).toEqual(sealed.map((_, n) => `${pageId}.${n}`));
    expect(got.items[0]).toEqual({
      id: `${pageId}.0`, to: HUMAN, pe_id: 'b1_pe_0', box: sealed[0].box, from_device: 'dev_atlas',
      from_actor: 'agent_atlas', batch_hash: 'batch_1', created_at_ms: T0,
    });
    // Another recipient sees nothing.
    expect((await listMailbox(DB(fake), OTHER, { limit: 100 })).items).toEqual([]);
  });

  it('is idempotent: a retried batch rewrites the same page identically', async () => {
    const fake = fresh();
    await stage(fake, 'batch_1', copies('b1', 8), T0);
    const first = JSON.stringify(mailboxDocs(fake));
    await stage(fake, 'batch_1', copies('b1', 8), T0);
    expect(JSON.stringify(mailboxDocs(fake))).toBe(first);
    expect(mailboxDocs(fake)).toHaveLength(1);
  });

  it('keeps one copy per PE and recipient (a repeated copy replaces the earlier one)', async () => {
    const fake = fresh();
    const sealed = copies('b1', 3);
    const result = await stage(fake, 'batch_1', [...sealed, { ...sealed[1], box: 'replacement' }], T0);
    expect(result.staged).toBe(3);
    const got = await listMailbox(DB(fake), HUMAN, { limit: 100 });
    expect(got.items.map((i) => i.box)).toEqual([sealed[0].box, 'replacement', sealed[2].box]);
  });

  it('chunks a large batch so no page passes the box budget, and lists every item', async () => {
    const fake = fresh();
    const big = copies('big', 5, 250_000);
    expect(await stage(fake, 'batch_big', big, T0)).toEqual({ staged: 5, refused: 0, pending: 5 });
    const docs = mailboxDocs(fake);
    expect(docs.length).toBe(3); // 2 + 2 + 1 boxes of 250 KB under a 700 KB budget
    for (const [, doc] of docs) {
      const bytes = (doc.items as { box: string }[]).reduce((t, i) => t + i.box.length, 0);
      expect(bytes).toBeLessThanOrEqual(MAILBOX_PAGE_BOX_BUDGET);
    }
    const all = await walk(fake, HUMAN, 2, false);
    expect(all.map((i) => i.pe_id).sort()).toEqual(big.map((b) => b.pe_id).sort());
  });

  it('RED: a foreign recipient cannot acknowledge another\'s items; the recipient can', async () => {
    const fake = fresh();
    await stage(fake, 'batch_1', copies('b1', 4), T0);
    const ids = (await listMailbox(DB(fake), HUMAN, { limit: 100 })).items.map((i) => i.id);
    expect(ids).toHaveLength(4);
    expect(await ackMailbox(DB(fake), OTHER, ids)).toBe(0);
    expect((await listMailbox(DB(fake), HUMAN, { limit: 100 })).items.map((i) => i.id)).toEqual(ids);
    expect(await ackMailbox(DB(fake), HUMAN, ids)).toBe(4);
    expect(mailboxDocs(fake)).toHaveLength(0);
  });

  it('a partially acknowledged page keeps the rest under the same ids; the last ack deletes it', async () => {
    const fake = fresh();
    await stage(fake, 'batch_1', copies('b1', 8), T0);
    const ids = (await listMailbox(DB(fake), HUMAN, { limit: 100 })).items.map((i) => i.id);
    const acked = [ids[0], ids[3], ids[7]];
    // Duplicates, unknown and malformed ids count nothing.
    expect(await ackMailbox(DB(fake), HUMAN, [...acked, ids[0], 'mp_unknown.1', 'a/b', `${ids[1].split('.')[0]}.x`])).toBe(3);
    const rest = (await listMailbox(DB(fake), HUMAN, { limit: 100 })).items.map((i) => i.id);
    expect(rest).toEqual(ids.filter((id) => !acked.includes(id)));
    expect(mailboxDocs(fake)).toHaveLength(1);
    // Re-acknowledging what is gone drops nothing.
    expect(await ackMailbox(DB(fake), HUMAN, acked)).toBe(0);
    // A bare page id is not an item: the page stays.
    expect(await ackMailbox(DB(fake), HUMAN, [mailboxPageId('batch_1', HUMAN, 0)])).toBe(0);
    expect(mailboxDocs(fake)).toHaveLength(1);
    expect(await ackMailbox(DB(fake), HUMAN, rest)).toBe(5);
    expect(mailboxDocs(fake)).toHaveLength(0);
  });

  it('a pre-page item document lists as a one-item page and acknowledges by its old id', async () => {
    const fake = fresh();
    const legacyId = await seedLegacy(fake, 'old_batch', 'pe_old', HUMAN, T0 - 60_000);
    await stage(fake, 'batch_1', copies('b1', 2), T0);
    const got = await listMailbox(DB(fake), HUMAN, { limit: 100 });
    expect(got.items.map((i) => i.id)).toEqual([legacyId, `${mailboxPageId('batch_1', HUMAN, 0)}.0`, `${mailboxPageId('batch_1', HUMAN, 0)}.1`]);
    expect(got.items[0]).toEqual({
      id: legacyId, to: HUMAN, pe_id: 'pe_old', box: 'legacy_box_pe_old', from_device: 'dev_old',
      from_actor: 'agent_atlas', batch_hash: 'old_batch', created_at_ms: T0 - 60_000,
    });
    // RED: the wrong shape of id for a legacy document drops nothing; so does a foreign recipient.
    expect(await ackMailbox(DB(fake), HUMAN, [`${legacyId}.0`])).toBe(0);
    expect(await ackMailbox(DB(fake), OTHER, [legacyId])).toBe(0);
    expect(fake.store.has(`${PE_MAILBOX_COLLECTION}/${legacyId}`)).toBe(true);
    expect(await ackMailbox(DB(fake), HUMAN, [legacyId])).toBe(1);
    expect(fake.store.has(`${PE_MAILBOX_COLLECTION}/${legacyId}`)).toBe(false);
  });

  it('a cursor walk across page boundaries returns every item exactly once, in order', async () => {
    for (const ackEach of [false, true]) {
      const fake = fresh();
      const expected: string[] = [];
      for (let i = 0; i < 3; i += 1) expected.push(await seedLegacy(fake, `old_${i}`, `pe_old_${i}`, HUMAN, T0 - 1_000 + i));
      for (let b = 0; b < 6; b += 1) {
        const sealed = copies(`b${b}`, 5);
        await stage(fake, `batch_${b}`, sealed, T0 + b * 3_600_000);
        expected.push(...sealed.map((_, n) => `${mailboxPageId(`batch_${b}`, HUMAN, 0)}.${n}`));
      }
      await stage(fake, 'batch_other', copies('o', 5), T0, OTHER); // never in HUMAN's walk
      for (const limit of [1, 3, 4, 5, 7, 100]) {
        const seen = await walk(fake, HUMAN, limit, false);
        expect(seen.length).toBe(33);
        expect(seen.map((i) => i.id)).toEqual(expected);
      }
      if (ackEach) {
        // The phone's pattern: list a page, acknowledge it, continue from the cursor.
        const seen = await walk(fake, HUMAN, 4, true);
        expect(seen.map((i) => i.id)).toEqual(expected);
        expect(mailboxDocs(fake).every(([, d]) => d.to === OTHER)).toBe(true);
        expect((await listMailbox(DB(fake), HUMAN, { limit: 100 })).items).toEqual([]);
      }
    }
  });

  it('the first page says how many items wait in all; later pages do not; acknowledged and foreign items are not counted', async () => {
    const fake = fresh();
    await seedLegacy(fake, 'old_0', 'pe_old_0', HUMAN, T0 - 1_000);
    for (let b = 0; b < 25; b += 1) await stage(fake, `batch_${b}`, copies(`b${b}`, 7), T0 + b * 60_000);
    await stage(fake, 'batch_other', copies('o', 40), T0, OTHER); // RED: another person's items never count
    const first = await listMailbox(DB(fake), HUMAN, { limit: 10 });
    expect(first.items).toHaveLength(10);
    expect(first.waiting).toBe(1 + 25 * 7);
    const second = await listMailbox(DB(fake), HUMAN, { limit: 10, afterId: first.next });
    expect(second.waiting).toBeUndefined();
    // RED: acknowledged items leave the count (a page partly acked counts only what is left).
    expect(await ackMailbox(DB(fake), HUMAN, first.items.map((i) => i.id))).toBe(10);
    expect((await listMailbox(DB(fake), HUMAN, { limit: 10 })).waiting).toBe(1 + 25 * 7 - 10);
    // One page is the whole mailbox: the count is that page.
    const small = fresh();
    await stage(small, 'batch_s', copies('s', 3), T0);
    expect(await listMailbox(DB(small), HUMAN, { limit: 100 })).toMatchObject({ next: null, waiting: 3 });
    expect((await listMailbox(DB(fresh()), HUMAN, { limit: 100 })).waiting).toBe(0);
  });

  it('an unrecognised cursor (e.g. a pre-page item id) starts over rather than skipping', async () => {
    const fake = fresh();
    await stage(fake, 'batch_1', copies('b1', 3), T0);
    const got = await listMailbox(DB(fake), HUMAN, { limit: 100, afterId: mailboxItemId('x', 'y', HUMAN) });
    expect(got.items).toHaveLength(3);
    expect(got.next).toBeNull();
  });
});

/**
 * Cost: a list's reads do not depend on the backlog. Counted by wrapping the database: every
 * query on the page collection and every page fetched by reference. RED control: the page scan
 * (index not complete) queries the pages and reads every one of them, more as the backlog grows.
 */
describe('pe mailbox: a list costs the same whatever the backlog', () => {
  function counted(fake: FakeFirestore): { db: Firestore; pageQueries: () => number; pagesRead: () => number } {
    let queries = 0;
    let read = 0;
    const db = DB(fake);
    const wrapped = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'collection') {
          return (name: string) => {
            const col = target.collection(name);
            if (name !== PE_MAILBOX_COLLECTION) return col;
            return new Proxy(col, {
              get(c, p, r) {
                if (p === 'where' || p === 'orderBy' || p === 'limit') {
                  return (...args: unknown[]) => {
                    const q = (c as unknown as Record<string, (...a: unknown[]) => unknown>)[p as string](...args);
                    return countQuery(q);
                  };
                }
                const v = Reflect.get(c, p, r);
                return typeof v === 'function' ? v.bind(c) : v;
              },
            });
          };
        }
        if (prop === 'getAll') {
          return async (...refs: { collectionPath?: string; parent?: { path?: string } }[]) => {
            read += refs.filter((r) => (r.collectionPath ?? r.parent?.path) === PE_MAILBOX_COLLECTION).length;
            return target.getAll(...(refs as never[]));
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    function countQuery(q: unknown): unknown {
      return new Proxy(q as object, {
        get(t, p, r) {
          const v = Reflect.get(t, p, r);
          if (p === 'get') {
            return async () => {
              queries += 1;
              const snap = await (v as () => Promise<{ docs: unknown[] }>).call(t);
              read += snap.docs.length;
              return snap;
            };
          }
          if (typeof v === 'function') return (...a: unknown[]) => countQuery((v as (...x: unknown[]) => unknown).apply(t, a));
          return v;
        },
      });
    }
    return { db: wrapped as Firestore, pageQueries: () => queries, pagesRead: () => read };
  }

  async function backlog(pages: number, indexed: boolean): Promise<FakeFirestore> {
    MODE = indexed ? 'indexed' : 'scan';
    const fake = fresh();
    for (let b = 0; b < pages; b += 1) await stage(fake, `batch_${b}`, copies(`b${b}`, 3), T0 + b * 60_000);
    return fake;
  }

  it('the indexed list never queries the page collection and reads the same few pages for 20 or 200 pages', async () => {
    const reads: number[] = [];
    for (const pages of [20, 200]) {
      const probe = counted(await backlog(pages, true));
      const first = await listMailbox(probe.db, HUMAN, { limit: 30 });
      expect(first.items).toHaveLength(30);
      expect(first.waiting).toBe(pages * 3);
      expect(probe.pageQueries()).toBe(0);
      reads.push(probe.pagesRead());
    }
    expect(reads[0]).toBeGreaterThan(0);
    expect(reads[1]).toBe(reads[0]);
    expect(reads[1]).toBeLessThanOrEqual(40);
  });

  it('RED: the page scan queries the pages and reads more as the backlog grows', async () => {
    const reads: number[] = [];
    for (const pages of [20, 200]) {
      const probe = counted(await backlog(pages, false));
      await listMailbox(probe.db, HUMAN, { limit: 100 });
      expect(probe.pageQueries()).toBeGreaterThan(0);
      reads.push(probe.pagesRead());
    }
    expect(reads[1]).toBeGreaterThan(reads[0]);
  });

  it('the waiting count follows stage, re-stage and acknowledgement through the head', async () => {
    const fake = await backlog(4, true);
    await stage(fake, 'batch_0', copies('b0', 3), T0 + 999); // a retried batch rewrites its page: no double count
    const first = await listMailbox(DB(fake), HUMAN, { limit: 2 });
    expect(first.waiting).toBe(12);
    expect(await ackMailbox(DB(fake), HUMAN, first.items.map((i) => i.id))).toBe(2);
    expect((await listMailbox(DB(fake), HUMAN, { limit: 2 })).waiting).toBe(10);
    // Walking to the end still returns every remaining item exactly once, in order.
    expect((await walk(fake, HUMAN, 3, false))).toHaveLength(10);
  });

  it('backfill: pages from before the index, one partly acknowledged live first, end with the exact count; a re-run adds nothing', async () => {
    MODE = 'indexed';
    const fake = fresh();
    for (let b = 0; b < 5; b += 1) await stage(fake, `batch_${b}`, copies(`b${b}`, 4), T0 + b * 60_000);
    // Make them pages from before the index: no entries, no count.
    for (const key of [...fake.store.keys()]) {
      if (key.startsWith(`${PE_MAILBOX_INDEX}/`)) fake.store.delete(key);
      if (key.startsWith(`${PE_MAILBOX_HEADS}/`)) fake.store.set(key, { version: '11111111-1111-4111-8111-111111111111' });
    }
    // A live acknowledgement of an unindexed page indexes what is left of it (and counts only that).
    const firstPage = `${mailboxPageId('batch_0', HUMAN, 0)}`;
    expect(await ackMailbox(DB(fake), HUMAN, [`${firstPage}.0`, `${firstPage}.1`])).toBe(2);
    const pageIds = mailboxDocs(fake).map(([k]) => k.slice(PE_MAILBOX_COLLECTION.length + 1));
    const kinds: string[] = [];
    for (const id of pageIds) kinds.push((await backfillMailboxIndexPage(DB(fake), id, { apply: true })).kind);
    expect(kinds.filter((k) => k === 'added')).toHaveLength(4);
    expect(kinds.filter((k) => k === 'already_indexed')).toHaveLength(1);
    const first = await listMailbox(DB(fake), HUMAN, { limit: 3 });
    expect(first.waiting).toBe(5 * 4 - 2);
    expect(await walk(fake, HUMAN, 3, false)).toHaveLength(18);
    // RED twin: a second run finds every page indexed and changes nothing.
    for (const id of pageIds) expect((await backfillMailboxIndexPage(DB(fake), id, { apply: true })).kind).toBe('already_indexed');
    expect((await listMailbox(DB(fake), HUMAN, { limit: 3 })).waiting).toBe(18);
  });

  it('a head the count created without a version is given one by peek (it never throws)', async () => {
    const fake = fresh();
    const page = mailboxItemId('legacy_batch', 'pe_x', 'agent:A');
    await asDb(fake).runTransaction(async (txn) => {
      indexMailboxPageInTxn(txn, DB(fake), { recipient: 'agent:A', pageId: page, createdAtMs: T0, items: 1 }, null, { bumpVersion: false });
    });
    const head = [...fake.store.entries()].find(([k]) => k.startsWith(`${PE_MAILBOX_HEADS}/`));
    expect(head?.[1].version).toBeUndefined();
    const peeked = await peekMailbox(DB(fake), 'agent:A');
    expect(peeked.version).toMatch(/^[a-f0-9-]{36}$/);
    expect((await peekMailbox(DB(fake), 'agent:A')).version).toBe(peeked.version);
  });

  it('a page deleted outside the mailbox (its sender\'s account) leaves the list and the count on the next read', async () => {
    const fake = await backlog(4, true);
    const victim = mailboxDocs(fake)[0][0];
    fake.store.delete(victim);
    const headWaiting = () => [...fake.store.entries()].find(([k]) => k.startsWith('pe_mailbox_heads_v1/'))?.[1].waiting;
    // RED twin: before the read the stale entry still counts (12); the read drops it and its 3 items.
    expect(headWaiting()).toBe(12);
    const first = await listMailbox(DB(fake), HUMAN, { limit: 2 });
    expect(first.items.every((i) => !victim.endsWith(i.id.split('.')[0]))).toBe(true);
    expect(first.waiting).toBe(9);
    expect(headWaiting()).toBe(9);
    expect(await walk(fake, HUMAN, 3, false)).toHaveLength(9);
  });

  it('keeps a restaged page when a reader saw it missing before the restage', async () => {
    const fake = fresh();
    fake.store.set(`${PE_MAILBOX_INDEX_STATE.collection}/${PE_MAILBOX_INDEX_STATE.doc}`, { complete: true });
    const sealed = copies('restaged', 3);
    await stage(fake, 'restaged-batch', sealed, T0);
    fake.store.delete(mailboxDocs(fake)[0][0]);
    const getAll = fake.getAll.bind(fake);
    fake.getAll = async (...refs) => {
      const snapshots = await getAll(...refs);
      fake.getAll = getAll;
      await stage(fake, 'restaged-batch', sealed, T0);
      return snapshots;
    };

    await listMailbox(DB(fake), HUMAN, { limit: 2 });
    expect((await listMailbox(DB(fake), HUMAN, { limit: 2 })).waiting).toBe(3);
    expect((await walk(fake, HUMAN, 2, false)).map(it => it.pe_id)).toEqual(sealed.map(it => it.pe_id));
  });

  it('uses the cursor to deliver large boxes within the response budget', async () => {
    const fake = fresh();
    fake.store.set(`${PE_MAILBOX_INDEX_STATE.collection}/${PE_MAILBOX_INDEX_STATE.doc}`, { complete: true });
    const sealed = copies('large', 12, 600_000);
    await stage(fake, 'large-batch', sealed, T0);
    const first = await listMailbox(DB(fake), HUMAN, { limit: 100 });
    expect(first.items).toHaveLength(6);
    expect(first.waiting).toBe(12);
    const second = await listMailbox(DB(fake), HUMAN, { limit: 100, afterId: first.next });
    expect([...first.items, ...second.items].map(it => it.pe_id).sort()).toEqual(sealed.map(it => it.pe_id).sort());
    expect(second.next).toBeNull();
  });

  it('does not skip the next page when the current page is restaged during a read', async () => {
    const fake = fresh();
    fake.store.set(`${PE_MAILBOX_INDEX_STATE.collection}/${PE_MAILBOX_INDEX_STATE.doc}`, { complete: true });
    await stage(fake, 'first-batch', copies('first', 2), T0);
    await stage(fake, 'second-batch', copies('second', 1), T0 + 1);
    const getAll = fake.getAll.bind(fake);
    fake.getAll = async (...refs) => {
      fake.getAll = getAll;
      await stage(fake, 'first-batch', copies('first', 2), T0 + 2);
      return getAll(...refs);
    };

    expect((await walk(fake, HUMAN, 1, false)).map(it => it.pe_id)).toEqual(['first_pe_0', 'first_pe_1', 'second_pe_0']);
  });
});

/**
 * The same walk against the Firestore EMULATOR (real ordered query + startAt/startAfter cursors,
 * real transactions). Skipped unless FIRESTORE_EMULATOR_HOST is set; recipients are unique per run.
 */
const emulatorSuite = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
emulatorSuite('pe mailbox on the Firestore emulator', () => {
  let db: Firestore;
  const RUN = `r${Date.now().toString(36)}`;
  beforeAll(async () => {
    process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT ?? 'demo-meter';
    const admin = (await import('firebase-admin')).default;
    if (admin.apps.length === 0) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
    db = admin.firestore();
  });

  it('walks every item exactly once across pages, acks partially, and refuses a foreign ack', async () => {
    const me = `human:mb_${RUN}`;
    const other = `human:mb_other_${RUN}`;
    const expected: string[] = [];
    for (let i = 0; i < 2; i += 1) expected.push(await seedLegacy(db, `old_${RUN}_${i}`, `pe_old_${i}`, me, T0 - 1_000 + i));
    for (let b = 0; b < 5; b += 1) {
      const sealed = copies(`b${b}`, 4);
      await stage(db, `batch_${RUN}_${b}`, sealed, T0 + b * 3_600_000, me);
      expected.push(...sealed.map((_, n) => `${mailboxPageId(`batch_${RUN}_${b}`, me, 0)}.${n}`));
    }
    await stage(db, `batch_${RUN}_other`, copies('o', 3), T0, other);
    for (const limit of [1, 3, 5, 100]) {
      expect((await walk(db, me, limit, false)).map((i) => i.id)).toEqual(expected);
    }
    // RED: the other recipient cannot drop my items.
    expect(await ackMailbox(db, other, expected)).toBe(0);
    // A partial ack keeps the rest of that page.
    expect(await ackMailbox(db, me, [expected[2], expected[3]])).toBe(2);
    const rest = expected.filter((_, i) => i !== 2 && i !== 3);
    expect((await walk(db, me, 3, false)).map((i) => i.id)).toEqual(rest);
    expect((await walk(db, me, 4, true)).map((i) => i.id)).toEqual(rest);
    expect((await listMailbox(db, me, { limit: 100 })).items).toEqual([]);
    expect((await listMailbox(db, other, { limit: 100 })).items).toHaveLength(3);
  });
});
