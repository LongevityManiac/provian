import { privateRetentionKey } from '../provenance/private-retention';
/**
 * PE METER — transit: a PE sealed to its recipient, held until acknowledgement.
 *
 * Every PE from a linked agent, or from a human's other devices, is also encrypted to that
 * human (an x25519 sealed box to the human's published recovery anchor, opened only with their
 * seed). The relay drops ciphertext once a recipient stores and acknowledges it, or after
 * 30 days. Sending computers keep their originals and can resend when the recipient returns.
 * Cloud backup runs on the recipient's device after receipt.
 *
 * PEs the relay itself authors (webhooks, chain watchers, institution events, Genesis) reach
 * their owner the same way (`meter-relay-authored.ts`).
 *
 * STORAGE: the relay keeps nothing per act. The sealed copies of one batch
 * to one recipient are ONE page document (chunked only when its boxes pass ~700 KB), so a batch
 * costs one write to stage, one read to list and one read + one delete to acknowledge — never one
 * of each per act. An item's id is `<pageId>.<n>` (opaque to clients), which locates its page
 * without a query. A pre-page item document (one doc per act: `id` = its doc id, no `items`) reads
 * as a one-item page whose item id is the doc id, so items staged before this change list and
 * acknowledge unchanged until they are filed or expire.
 */

import { FieldPath, FieldValue, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { createHash, createHmac, randomUUID } from 'crypto';
import { decodePrivateRecord, rawPrivateFirestore } from '../provenance/private-store';
import { isValidFirestoreDocumentId } from '../../firestore-document-id';
import { ACCOUNT_DELETION_FENCE } from '../wallet/account-deletion-state';
import { expireAt, METER_BATCHES_COLLECTION, METER_SETTLED_CLAIM_LIFETIME_MS, PE_MAILBOX_COLLECTION, PE_MAILBOX_LIFETIME_MS, relayDeviceId } from './meter-store';
import type { SealedCopy } from './meter-wire';

/** Tiny opaque notification head: one point read, no mailbox query or ciphertext retrieval. */
export const PE_MAILBOX_HEADS = 'pe_mailbox_heads_v1';
function mailboxHeadId(recipient: string): string {
  return createHmac('sha256', privateRetentionKey()).update('meter-mailbox-head:v1\0' + recipient).digest('hex');
}
function mailboxHeadRef(db: Firestore, recipient: string): FirebaseFirestore.DocumentReference {
  return db.collection(PE_MAILBOX_HEADS).doc(mailboxHeadId(recipient));
}

/**
 * The mailbox index: one tiny entry per waiting page, under the recipient's opaque head id, keyed so
 * that document-id order is page order (created_at_ms, then page id). Entries hold only the page id,
 * its time and how many items it still holds — no box, no PE id, no identity. A list reads only the
 * entries it needs and then those pages, so it costs the same however large the backlog is; the
 * waiting count lives on the head (`waiting`), kept in the same transactions that change a page.
 */
export const PE_MAILBOX_INDEX = 'pe_mailbox_index_v1';
/** Observer copies are recoverable from the sending computer and excluded from durable exports. */
export const PE_AGENT_MAILBOX_COLLECTION = 'pe_agent_mailbox_v1';
/** Expiry events survive Firestore TTL so the sweeper can reconcile the index and head. */
export const PE_MAILBOX_EXPIRIES = 'pe_mailbox_expiries_v1';
export const MAILBOX_INDEX_PAGES = 'pages';
/** The one-time backfill marks the index complete here; until then lists read the pages as before. */
export const PE_MAILBOX_INDEX_STATE = { collection: 'system_status', doc: 'pe_mailbox_index' } as const;
const OBSERVER_MAILBOX_MIGRATION = 'pe_mailbox_retention_migration';
export const PE_MAILBOX_ORIGIN_MIGRATION = 'pe_mailbox_origin_migration_v1';

export type PersonalObserverOrigin = 'personal_mac' | 'personal_computer';
type MailboxOrigin = PersonalObserverOrigin | 'agent' | 'relay' | 'unverified';

/** The desktop observer registers the same device type on Mac, Windows and Linux. */
export function personalMailboxObserver(device: { owner_type?: unknown; device_type?: unknown; platform?: unknown } | undefined): PersonalObserverOrigin | undefined {
  if (device?.owner_type !== 'human' || device.device_type !== 'coding_workstation') return undefined;
  return typeof device.platform === 'string' && /^(darwin|macos|mac os x|mac)$/i.test(device.platform.trim())
    ? 'personal_mac' : 'personal_computer';
}

/** One-time migration evidence. It carries counts and a keyed device group only. */
function migrationOrigin(page: MailboxPage, source: MailboxOrigin, fast: boolean) {
  return {
    source, items: page.items.length, fast,
    ...((source === 'personal_mac' || source === 'personal_computer') && {
      device_group: createHmac('sha256', privateRetentionKey()).update('mailbox-origin-device:v1\0' + page.from_device).digest('hex'),
    }),
  };
}

async function readMailboxOrigin(tx: Transaction, db: Firestore, page: MailboxPage): Promise<MailboxOrigin> {
  if (page.from_actor && page.from_device === relayDeviceId(page.from_actor)) return 'relay';
  if (page.from_device.startsWith('relay:') || !isValidFirestoreDocumentId(page.from_device)
      || !isValidFirestoreDocumentId(page.batch_hash)) return 'unverified';
  const [device, batch] = await Promise.all([
    tx.get(db.collection('devices').doc(page.from_device)),
    tx.get(db.collection(METER_BATCHES_COLLECTION).doc(page.batch_hash)),
  ]);
  const binding = batch.data();
  const sender = device.data();
  if (binding?.device_id !== page.from_device || binding.actor_id !== page.from_actor
      || typeof binding.transit_digest !== 'string' || !binding.transit_digest) return 'unverified';
  if (sender?.owner_type === 'agent' && binding.transit_recipients?.linked_human === page.to) return 'agent';
  const personal = personalMailboxObserver(sender);
  return personal && sender?.owner_user_id === page.from_actor && page.to === `human:${page.from_actor}`
    && binding.transit_recipients?.owner === page.to ? personal : 'unverified';
}
export function mailboxIndexKey(createdAtMs: number, pageId: string): string {
  return `${String(Math.max(0, Math.floor(createdAtMs))).padStart(15, '0')}.${pageId}`;
}
function mailboxIndexCollection(db: Firestore, recipient: string): FirebaseFirestore.CollectionReference {
  return mailboxIndexByHead(db, mailboxHeadId(recipient));
}
function mailboxIndexByHead(db: Firestore, headId: string): FirebaseFirestore.CollectionReference {
  return db.collection(PE_MAILBOX_INDEX).doc(headId).collection(MAILBOX_INDEX_PAGES);
}
function indexedPageRef(db: Firestore, data: FirebaseFirestore.DocumentData): FirebaseFirestore.DocumentReference {
  const collection = data.agent_transit === true ? PE_AGENT_MAILBOX_COLLECTION : PE_MAILBOX_COLLECTION;
  return db.collection(collection).doc(String(data.page_id ?? ''));
}
export function mailboxIndexRef(db: Firestore, recipient: string, createdAtMs: number, pageId: string): FirebaseFirestore.DocumentReference {
  return mailboxIndexCollection(db, recipient).doc(mailboxIndexKey(createdAtMs, pageId));
}

/** The index entry a page's stored time names, as read inside the caller's transaction (null = none). */
export interface MailboxIndexEntryRead {
  readonly createdAtMs: number;
  readonly items: number;
}

/**
 * Read, inside the caller's transaction, the index entry for a stored page (keyed by the page's
 * stored time). A page written before the index existed has none until the backfill adds it.
 */
export async function readMailboxIndexEntryInTxn(
  txn: Transaction,
  db: Firestore,
  recipient: string,
  createdAtMs: number,
  pageId: string,
): Promise<MailboxIndexEntryRead | null> {
  const snap = await txn.get(mailboxIndexRef(db, recipient, createdAtMs, pageId));
  if (!snap.exists) return null;
  const items = Number(snap.data()?.items);
  return { createdAtMs, items: Number.isSafeInteger(items) && items > 0 ? items : 0 };
}

/**
 * Record, inside the caller's transaction, that a page now holds `items` waiting items (0 = gone).
 * `prior` is the page's index entry as read in this transaction (null when it has none). The head's
 * `waiting` always moves by exactly the change to the entries, so `waiting` is the sum of the
 * entries' items whatever order stages, acknowledgements and the backfill run in. This only writes:
 * every read must already be done.
 */
export function indexMailboxPageInTxn(
  txn: Transaction,
  db: Firestore,
  page: { readonly recipient: string; readonly pageId: string; readonly createdAtMs: number; readonly items: number; readonly agentTransit?: boolean },
  prior: MailboxIndexEntryRead | null,
  options: { readonly bumpVersion: boolean },
): void {
  if (prior !== null && (prior.createdAtMs !== page.createdAtMs || page.items === 0)) {
    txn.delete(mailboxIndexRef(db, page.recipient, prior.createdAtMs, page.pageId));
  }
  if (page.items > 0) {
    txn.set(mailboxIndexRef(db, page.recipient, page.createdAtMs, page.pageId), {
      page_id: page.pageId,
      created_at_ms: page.createdAtMs,
      items: page.items,
      ...(page.agentTransit === true ? { agent_transit: true } : {}),
    });
  }
  const delta = page.items - (prior?.items ?? 0);
  const head: Record<string, unknown> = {};
  if (options.bumpVersion) head.version = randomUUID();
  if (delta !== 0) head.waiting = FieldValue.increment(delta);
  if (Object.keys(head).length > 0) txn.set(mailboxHeadRef(db, page.recipient), head, { merge: true });
}

const indexStateMemo = new WeakMap<object, { at: number; value: Promise<boolean> }>();
const INDEX_STATE_TTL_MS = 60_000;
/** Whether the one-time backfill has indexed every page (one read per instance per minute). */
async function mailboxIndexComplete(db: Firestore): Promise<boolean> {
  const now = Date.now();
  const memo = indexStateMemo.get(db);
  if (memo && now - memo.at < INDEX_STATE_TTL_MS) return memo.value;
  const value = db.collection(PE_MAILBOX_INDEX_STATE.collection).doc(PE_MAILBOX_INDEX_STATE.doc).get()
    .then((snap) => snap.data()?.complete === true);
  indexStateMemo.set(db, { at: now, value });
  value.catch(() => { if (indexStateMemo.get(db)?.value === value) indexStateMemo.delete(db); });
  return value;
}
/** Delete a recipient's index and head (with the account that owns them). Bounded pages of 400. */
export async function deleteMailboxIndex(db: Firestore, recipient: string): Promise<number> {
  let deleted = 0;
  const limit = 200;
  for (;;) {
    const snap = await mailboxIndexCollection(db, recipient).limit(limit).get();
    if (snap.empty) break;
    const batch = db.batch();
    for (const doc of snap.docs) {
      batch.delete(doc.ref);
      const pageId: unknown = doc.get('page_id');
      if (typeof pageId === 'string' && isValidFirestoreDocumentId(pageId)) {
        batch.delete(db.collection(PE_MAILBOX_EXPIRIES).doc(pageId));
      }
    }
    await batch.commit();
    deleted += snap.size;
    if (snap.size < limit) break;
  }
  await mailboxHeadRef(db, recipient).delete();
  return deleted;
}

/** One receipt-worker step. The account write fence has already stopped new mailbox writes. */
export async function deleteMailboxIndexPage(db: Firestore, recipient: string, guard: (tx: Transaction) => Promise<void>): Promise<boolean> {
  const limit = 24;
  return db.runTransaction(async tx => {
    await guard(tx);
    const entries = await tx.get(mailboxIndexCollection(db, recipient).limit(limit));
    for (const doc of entries.docs) {
      tx.delete(doc.ref);
      const pageId: unknown = doc.get('page_id');
      if (typeof pageId === 'string' && isValidFirestoreDocumentId(pageId)) {
        tx.delete(db.collection(PE_MAILBOX_EXPIRIES).doc(pageId));
      }
    }
    if (entries.size < limit) tx.delete(mailboxHeadRef(db, recipient));
    return entries.size === limit;
  });
}

/** Tests and the backfill reset the per-instance memo. */
export function resetMailboxIndexStateMemo(db: Firestore): void {
  indexStateMemo.delete(db);
}
export async function peekMailbox(db: Firestore, recipient: string, nowMs?: number): Promise<{ version: string }> {
  const ref = mailboxHeadRef(db, recipient), snap = await ref.get();
  let value: unknown = snap.data()?.version;
  if (!snap.exists) {
    // The first check ALWAYS drains: the daemon has no previous version, including for legacy pages.
    const version = randomUUID();
    try { await ref.create({ version }); value = version; }
    catch (error) {
      if ((error as { code?: unknown })?.code !== 6) throw error;
      value = (await ref.get()).data()?.version;
    }
  }
  if (snap.exists && value === undefined) {
    // A head the index's count created before any stage wrote a version: give it one, once.
    value = await db.runTransaction(async (txn) => {
      const current = (await txn.get(ref)).data()?.version;
      if (current !== undefined) return current;
      const version = randomUUID();
      txn.set(ref, { version }, { merge: true });
      return version;
    });
  }
  if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value)) throw new Error('mailbox_head_invalid');
  if (nowMs !== undefined && !mailboxPresenceIsFresh(snap.data()?.mobile_seen_at_ms, nowMs)) {
    await recordMobileMailboxRead(db, recipient, nowMs);
  }
  return { version: value };
}

export interface MailboxItem {
  readonly id: string;
  readonly to: string;
  readonly pe_id: string;
  readonly box: string;
  readonly box_codec?: 'deflate-raw';
  readonly from_device: string;
  readonly from_actor: string;
  readonly batch_hash: string;
  readonly created_at_ms: number;
  readonly agent_transit?: true;
}

/** One sealed copy inside a page. `n` is its stable position in the page (never renumbered). */
export interface MailboxPageItem {
  readonly n: number;
  readonly pe_id: string;
  readonly box: string;
  readonly compressed_box?: string;
}

/** The stored page: every sealed copy of one batch to one recipient (one chunk of them). */
export interface MailboxPage {
  readonly id: string;
  readonly to: string;
  readonly from_device: string;
  readonly from_actor: string;
  readonly batch_hash: string;
  readonly created_at_ms: number;
  readonly agent_expires_at_ms?: number;
  readonly items: readonly MailboxPageItem[];
}

/** Box + pe-id characters per page before a new chunk starts (Firestore's limit is 1 MiB). */
export const MAILBOX_PAGE_BOX_BUDGET = 700_000;
/** Items per page, whatever their size. */
export const MAILBOX_PAGE_MAX_ITEMS = 500;
/** Pages per WriteBatch commit (each ≤ ~0.7 MB, under the 10 MiB request limit). */
const PAGES_PER_COMMIT = 10;
/** Page transactions an acknowledgement runs at once. */
const ACK_CONCURRENCY = 16;
export const PE_MAILBOX_ACKS_COLLECTION = 'pe_mailbox_acks_v1';
/** Query rounds one list may run (a round reads only the pages it expects to need). */
const LIST_MAX_ROUNDS = 8;
/** Pages the first list round reads (a phone draining hourly finds one or two). */
const LIST_FIRST_ROUND_PAGES = 4;
/** Cursor `n` meaning "past every item of this page". */
const PAGE_END_N = 999_999;

const PAGE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CURSOR = /^c1\.(\d{1,16})\.([A-Za-z0-9_-]{1,128})\.(\d{1,6})$/;
const MOBILE_RETURN_WINDOW_MS = 24 * 60 * 60 * 1000;
const MOBILE_PRESENCE_WRITE_INTERVAL_MS = 60 * 60 * 1000;

function mailboxPresenceIsFresh(seen: unknown, nowMs: number): boolean {
  return typeof seen === 'number' && seen <= nowMs && nowMs - seen < MOBILE_PRESENCE_WRITE_INTERVAL_MS;
}

/** A first-page mailbox request signals that the authenticated recipient is receiving mail again. */
export async function recordMobileMailboxRead(
  db: Firestore, recipient: string, nowMs: number, mayRecord?: (tx: Transaction) => Promise<boolean>,
): Promise<void> {
  const ref = mailboxHeadRef(db, recipient);
  await db.runTransaction(async (txn) => {
    const seen = (await txn.get(ref)).get('mobile_seen_at_ms');
    if (mailboxPresenceIsFresh(seen, nowMs)) return;
    if (mayRecord && !(await mayRecord(txn))) return;
    txn.set(ref, { mobile_seen_at_ms: nowMs }, { merge: true });
  });
}

function agentMailboxExpiry(data: Record<string, unknown> | undefined): number | undefined {
  const value = data?.agent_expires_at_ms;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Count neither copies nor siblings when deciding if a settled batch still serves proofs. */
export async function batchHasWaitingMailboxPage(txn: Transaction, db: Firestore, batchHash: string, exceptPageId?: string): Promise<boolean> {
  const limit = exceptPageId === undefined ? 1 : 2;
  for (const collection of [PE_MAILBOX_COLLECTION, PE_AGENT_MAILBOX_COLLECTION]) {
    const pages = await txn.get(db.collection(collection).where('batch_hash', '==', batchHash).limit(limit));
    if (pages.docs.some(page => page.id !== exceptPageId)) return true;
  }
  return false;
}

/** The id of a pre-page item document (one per act). Kept for the legacy shape's tests/tools. */
export function mailboxItemId(batchHash: string, peId: string, to: string): string {
  return `mb_${createHash('sha256').update(`${batchHash}|${peId}|${to}`).digest('hex').slice(0, 40)}`;
}

/** The page holding chunk `chunk` of a batch's sealed copies to `to` (deterministic: retries rewrite it). */
export function mailboxPageId(batchHash: string, to: string, chunk: number): string {
  return `mp_${createHash('sha256').update(`${batchHash}|${to}|${chunk}`).digest('hex').slice(0, 40)}`;
}

/** An item's opaque id: its page and its stable position there. */
export function mailboxPageItemId(pageId: string, n: number): string {
  return `${pageId}.${n}`;
}

/** Split one recipient's copies into pages by size (input order kept). */
function chunkItems(copies: readonly Omit<SealedCopy, 'to'>[]): MailboxPageItem[][] {
  const chunks: MailboxPageItem[][] = [];
  let current: MailboxPageItem[] = [];
  let bytes = 0;
  for (const copy of copies) {
    const size = copy.box.length + copy.pe_id.length + 16 +
      (copy.compressed_box === undefined ? 0 : copy.compressed_box.length + 24);
    if (current.length > 0 && (bytes + size > MAILBOX_PAGE_BOX_BUDGET || current.length >= MAILBOX_PAGE_MAX_ITEMS)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push({ n: current.length, ...copy });
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Write sealed copies: one page per (batch, recipient, chunk). Idempotent: a retried batch rewrites the same pages. */
export async function stageSealedCopies(
  db: Firestore,
  input: {
    readonly batchHash: string;
    readonly deviceId: string;
    readonly actorId: string;
    readonly sealed: readonly SealedCopy[];
    /**
     * Resolve a copy's `to` alias to its recipient key, or null when this device may not seal to
     * it. Devices name a role, not an identity: `linked_human` (an agent's linked human) or
     * `owner` (a human device's own owner, i.e. their phone). The relay resolves it.
     */
    readonly resolveRecipient: (to: string) => string | null;
    /** Only a sending computer can renew an expired delivery from its original. */
    readonly agentTransit?: 'initial' | 'redelivery';
    readonly personalObserver?: PersonalObserverOrigin;
    readonly nowMs: number;
    /** A retry of relay-authored work keeps the age of the original copy. */
    readonly authoredAtMs?: number;
    /** Live writers recheck the human recipient in the same transaction as the mailbox write. */
    readonly requireLiveHuman?: boolean;
    readonly linkedAgentWalletId?: string;
  },
): Promise<{ readonly staged: number; readonly refused: number; readonly pending: number; readonly waitingForPhone?: true }> {
  // Deployments still building the index keep the legacy representation until it can serve both.
  const agentTransit = input.agentTransit !== undefined && await mailboxIndexComplete(db) ? input.agentTransit : undefined;
  let refused = 0;
  // recipient → pe_id → box. One copy per (pe, recipient), as the per-item ids always keyed it:
  // a repeated copy replaces the earlier one in place.
  const byRecipient = new Map<string, Map<string, Omit<SealedCopy, 'to'>>>();
  for (const copy of input.sealed) {
    const recipient = input.resolveRecipient(copy.to);
    if (recipient === null) {
      refused += 1;
      continue;
    }
    let copies = byRecipient.get(recipient);
    if (copies === undefined) {
      copies = new Map();
      byRecipient.set(recipient, copies);
    }
    copies.set(copy.pe_id, { pe_id: copy.pe_id, box: copy.box,
      ...(typeof copy.compressed_box === 'string' ? { compressed_box: copy.compressed_box } : {}),
    });
  }

  let staged = 0;
  const pages: { id: string; doc: Record<string, unknown> }[] = [];
  for (const [recipient, copies] of byRecipient) {
    const chunks = chunkItems([...copies.values()]);
    chunks.forEach((items, chunk) => {
      const id = mailboxPageId(input.batchHash, recipient, chunk);
      pages.push({
        id,
        doc: {
          id,
          to: recipient,
          from_device: input.deviceId,
          from_actor: input.actorId,
          batch_hash: input.batchHash,
          created_at_ms: input.nowMs,
          items,
        },
      });
      staged += items.length;
    });
  }
  let pending = 0;
  let waitingForPhone = false;
  for (const page of pages) {
    const result = await db.runTransaction(async txn => {
      const recipient = String(page.doc.to);
      if (input.requireLiveHuman && recipient.startsWith('human:')) {
        const userId = recipient.slice('human:'.length);
        const auth = await txn.get(db.collection('auth_secrets').doc(userId));
        if (!auth.exists || auth.get(ACCOUNT_DELETION_FENCE) === true) return { pending: 0 };
        if (input.linkedAgentWalletId) {
          const link = await txn.get(db.collection('agent_wallets').doc(input.linkedAgentWalletId));
          if (link.get('linked_human_user_id') !== userId) return { pending: 0 };
        }
      }
      const ack = await txn.get(db.collection(PE_MAILBOX_ACKS_COLLECTION).doc(page.id));
      const legacyRef = db.collection(PE_MAILBOX_COLLECTION).doc(page.id);
      const writeRef = agentTransit === undefined ? legacyRef : db.collection(PE_AGENT_MAILBOX_COLLECTION).doc(page.id);
      const current = await txn.get(writeRef);
      const stored = current.exists || agentTransit === undefined ? current : await txn.get(legacyRef);
      const batchRef = db.collection(METER_BATCHES_COLLECTION).doc(input.batchHash);
      const batch = (await txn.get(batchRef)).data();
      for (const snap of [ack, stored]) {
        if (snap.exists && (snap.data()?.from_device !== input.deviceId || snap.data()?.from_actor !== input.actorId)) {
          throw new Error('transit_sender_mismatch');
        }
      }
      const acknowledged = new Set<number>((ack.data()?.ns ?? []) as number[]);
      const items = (page.doc.items as MailboxPageItem[]).filter(it => !acknowledged.has(it.n));
      const storedPage = stored.exists ? readMailboxPage(page.id, stored.data()) : null;
      const movedPersonalPage = agentTransit !== undefined && input.personalObserver && !current.exists && storedPage;
      const originRef = movedPersonalPage ? rawPrivateFirestore(db).collection(PE_MAILBOX_ORIGIN_MIGRATION).doc(page.id) : undefined;
      const origin = originRef && await txn.get(originRef);
      if (items.length > 0) {
        const expiryRef = db.collection(PE_MAILBOX_EXPIRIES).doc(page.id);
        const expiry = (await txn.get(expiryRef)).data();
        const priorCreatedAtMs = storedPage?.page.created_at_ms
          ?? (typeof expiry?.created_at_ms === 'number' ? expiry.created_at_ms : input.authoredAtMs ?? input.nowMs);
        const priorExpiresAtMs = storedPage?.page.agent_expires_at_ms
          ?? agentMailboxExpiry(expiry)
          ?? priorCreatedAtMs + PE_MAILBOX_LIFETIME_MS;
        const expired = priorExpiresAtMs <= input.nowMs;
        let renew = false;
        let startDelivery = false;
        // A replay must not keep putting the same expired copies back during an absence. Leave
        // them pending in the sender's outbox so installed observers also retry when the phone returns.
        if (storedPage === null || (agentTransit !== undefined && expired)) {
          const head = await txn.get(mailboxHeadRef(db, recipient));
          const value: unknown = head.get('mobile_seen_at_ms');
          const seen = typeof value === 'number' && Number.isSafeInteger(value) && value <= input.nowMs ? value : null;
          const started: unknown = head.get('agent_delivery_started_at_ms');
          if (agentTransit !== 'redelivery' && storedPage === null) {
            const start = typeof started === 'number' && Number.isSafeInteger(started) && started <= input.nowMs ? started : null;
            const lastActive = seen ?? start;
            // A phone that has been away for the entire transit period starts receiving new
            // copies again only after it returns. The accepted batch's receipt permits replay.
            if (lastActive !== null && input.nowMs - lastActive >= PE_MAILBOX_LIFETIME_MS) {
              return agentTransit === undefined
                ? { pending: 0 }
                : { pending: items.length, waitingForPhone: true };
            }
            startDelivery = lastActive === null;
          }
          if (agentTransit !== undefined && (expired || agentTransit === 'redelivery')) {
            renew = seen !== null && input.nowMs - seen < MOBILE_RETURN_WINDOW_MS;
            // Leave a new deadline untouched. Existing verified legacy copies also get their
            // original deadline and are moved out of the durable mailbox below.
            if (!renew && (!expired || storedPage === null || current.exists)) {
              return { pending: items.length, waitingForPhone: true };
            }
          }
        }
        if (expired && agentTransit === undefined) return { pending: 0 };
        // Observers check delivery by replaying the exact sealed batch. A page
        // already in the right collection keeps its deadline, head and version.
        if (!expired && current.exists && storedPage && !storedPage.legacy && storedPage.page.agent_expires_at_ms !== undefined &&
          storedPage.page.items.length === items.length && storedPage.page.items.every((prior, index) =>
            prior.n === items[index].n && prior.pe_id === items[index].pe_id && prior.box === items[index].box &&
            prior.compressed_box === items[index].compressed_box)) {
          return { pending: items.length };
        }
        const prior = await readMailboxIndexEntryInTxn(txn, db, recipient, priorCreatedAtMs, page.id);
        // Retrying an existing page preserves its index cursor and deadline. A newly delivered
        // copy starts a new window only when the phone has returned.
        const createdAtMs = renew ? input.nowMs : priorCreatedAtMs;
        const expiresAtMs = renew ? createdAtMs + PE_MAILBOX_LIFETIME_MS : priorExpiresAtMs;
        if (batch?.per_batch_pricing === true && batch.expire_at != null) txn.update(batchRef, { expire_at: null });
        txn.set(writeRef, {
          ...page.doc,
          created_at_ms: createdAtMs,
          items,
          agent_expires_at_ms: expiresAtMs,
          expire_at: expireAt(expiresAtMs),
        });
        if (agentTransit !== undefined && !current.exists && stored.exists) {
          txn.delete(legacyRef);
          if (originRef && !origin?.exists && storedPage && input.personalObserver) {
            txn.create(originRef, migrationOrigin(storedPage.page, input.personalObserver, true));
          }
        }
        txn.set(expiryRef, {
          mailbox_head: mailboxHeadId(recipient), created_at_ms: createdAtMs, agent_expires_at_ms: expiresAtMs,
          regular: agentTransit === undefined,
        });
        indexMailboxPageInTxn(txn, db, {
          recipient,
          pageId: page.id,
          createdAtMs,
          items: items.length,
          agentTransit: agentTransit !== undefined,
        }, prior, { bumpVersion: true });
        if (startDelivery) {
          txn.set(mailboxHeadRef(db, recipient), { agent_delivery_started_at_ms: input.nowMs }, { merge: true });
        }
      }
      return { pending: items.length };
    });
    pending += result.pending;
    waitingForPhone ||= result.waitingForPhone === true;
  }
  return { staged, refused, pending, ...(waitingForPhone ? { waitingForPhone: true as const } : {}) };
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

/**
 * Read a stored document as a page. A pre-page item document (no `items`) is a one-item page whose
 * item id is the document id. Null when the document is neither shape.
 */
export function readMailboxPage(id: string, data: Record<string, unknown> | undefined): { page: MailboxPage; legacy: boolean } | null {
  if (data === undefined) return null;
  const to = typeof data.to === 'string' ? data.to : null;
  const createdAt = typeof data.created_at_ms === 'number' ? data.created_at_ms : null;
  if (to === null || createdAt === null) return null;
  const head = {
    id,
    to,
    from_device: typeof data.from_device === 'string' ? data.from_device : '',
    from_actor: typeof data.from_actor === 'string' ? data.from_actor : '',
    batch_hash: typeof data.batch_hash === 'string' ? data.batch_hash : '',
    created_at_ms: createdAt,
    agent_expires_at_ms: agentMailboxExpiry(data),
  };
  if (Array.isArray(data.items)) {
    const items: MailboxPageItem[] = [];
    for (const raw of data.items as unknown[]) {
      if (isRecord(raw) && typeof raw.n === 'number' && Number.isSafeInteger(raw.n)
        && typeof raw.pe_id === 'string' && typeof raw.box === 'string') {
        items.push({ n: raw.n, pe_id: raw.pe_id, box: raw.box,
          ...(typeof raw.compressed_box === 'string' ? { compressed_box: raw.compressed_box } : {}),
        });
      }
    }
    return { page: { ...head, items }, legacy: false };
  }
  if (typeof data.pe_id !== 'string' || typeof data.box !== 'string') return null;
  return { page: { ...head, items: [{ n: 0, pe_id: data.pe_id, box: data.box }] }, legacy: true };
}

interface ListCursor {
  readonly createdAtMs: number;
  readonly pageId: string;
  /** Items of `pageId` at or before this position were already returned. */
  readonly n: number;
}

interface MailboxListOptions {
  readonly limit: number;
  readonly afterId?: string | null;
  readonly nowMs?: number;
  readonly acceptCompressed?: boolean;
  readonly receiptDownload?: boolean;
  readonly verifiedAgentCopiesOnly?: boolean;
}

interface MailboxListResult {
  readonly items: MailboxItem[];
  readonly next: string | null;
  readonly waiting?: number;
  /** Last scanned position even on the last response, for durable incremental receipt. */
  readonly resume?: string | null;
}

function mailboxBox(item: MailboxPageItem, options: MailboxListOptions): Pick<MailboxItem, 'box' | 'box_codec'> {
  return options.acceptCompressed && item.compressed_box
    ? { box: item.compressed_box, box_codec: 'deflate-raw' }
    : { box: item.box };
}

function mailboxPageExpired(page: MailboxPage, nowMs: number): boolean {
  return (page.agent_expires_at_ms ?? page.created_at_ms + PE_MAILBOX_LIFETIME_MS) <= nowMs;
}

function encodeCursor(c: ListCursor): string {
  return `c1.${c.createdAtMs}.${c.pageId}.${c.n}`;
}

/** Null for an absent or unrecognised cursor (e.g. a pre-page item id): the list starts over, which is safe — clients file by item id. */
function decodeCursor(raw: string | null | undefined): ListCursor | null {
  if (!raw) return null;
  const m = CURSOR.exec(raw);
  if (m === null) return null;
  const createdAtMs = Number(m[1]);
  const n = Number(m[3]);
  if (!Number.isSafeInteger(createdAtMs) || !Number.isSafeInteger(n)) return null;
  return { createdAtMs, pageId: m[2], n };
}

/** A recipient's waiting items, oldest first, bounded. `afterId` is the previous answer's opaque `next`. */
export async function listMailbox(
  db: Firestore,
  recipient: string,
  options: MailboxListOptions,
): Promise<MailboxListResult> {
  if (await mailboxIndexComplete(db)) return listMailboxIndexed(db, recipient, options);
  if (options.verifiedAgentCopiesOnly) return { items: [], next: null };
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit)));
  const want = limit + 1; // one past the page tells whether more wait
  const cursor = decodeCursor(options.afterId);
  const base = db.collection(PE_MAILBOX_COLLECTION)
    .where('to', '==', recipient)
    .orderBy('created_at_ms', 'asc')
    .orderBy('id', 'asc');

  const found: { item: MailboxItem; at: ListCursor }[] = [];
  let start: { createdAtMs: number; id: string; inclusive: boolean } | null = cursor === null
    ? null
    : { createdAtMs: cursor.createdAtMs, id: cursor.pageId, inclusive: true };
  let pageLimit = Math.min(want, LIST_FIRST_ROUND_PAGES);
  let pagesRead = 0;
  let exhausted = false;
  let lastScanned: ListCursor | null = null;
  for (let round = 0; round < LIST_MAX_ROUNDS && found.length < want; round += 1) {
    let query = base.limit(pageLimit);
    if (start !== null) {
      query = start.inclusive ? query.startAt(start.createdAtMs, start.id) : query.startAfter(start.createdAtMs, start.id);
    }
    const snap = await query.get();
    for (const doc of snap.docs) {
      const read = readMailboxPage(doc.id, doc.data());
      const createdAtMs = read?.page.created_at_ms ?? Number(doc.get('created_at_ms'));
      lastScanned = { createdAtMs: Number.isSafeInteger(createdAtMs) ? createdAtMs : 0, pageId: doc.id, n: PAGE_END_N };
      if (read === null || mailboxPageExpired(read.page, nowMs)) continue;
      const page = read.page;
      for (const it of page.items) {
        if (cursor !== null && doc.id === cursor.pageId && it.n <= cursor.n) continue;
        found.push({
          item: {
            id: read.legacy ? page.id : mailboxPageItemId(page.id, it.n),
            to: page.to,
            pe_id: it.pe_id,
            ...mailboxBox(it, options),
            from_device: page.from_device,
            from_actor: page.from_actor,
            batch_hash: page.batch_hash,
            created_at_ms: page.created_at_ms,
            ...(options.receiptDownload ? { agent_transit: true as const } : {}),
          },
          at: { createdAtMs: page.created_at_ms, pageId: page.id, n: it.n },
        });
      }
    }
    pagesRead += snap.docs.length;
    if (snap.docs.length < pageLimit) {
      exhausted = true;
      break;
    }
    const last = lastScanned;
    if (last === null) break;
    start = { createdAtMs: last.createdAtMs, id: last.pageId, inclusive: false };
    const perPage = Math.max(1, found.length / Math.max(1, pagesRead));
    pageLimit = Math.max(1, Math.min(want, Math.ceil((want - found.length) / perPage) + 1));
  }

  const out = found.slice(0, limit);
  let next: string | null = null;
  if (found.length > limit) {
    next = encodeCursor(out[out.length - 1].at);
  } else if (!exhausted && lastScanned !== null) {
    // Rounds ran out before the end: every item of the scanned pages was returned; resume after them.
    next = encodeCursor(lastScanned);
  }
  // The first page also says how many items wait in all, so the phone can show its progress while
  // it files a backlog. One page is the whole mailbox: no extra read.
  if (cursor === null) {
    const waiting = next === null ? out.length : await countMailbox(db, recipient, nowMs);
    return { items: out.map((f) => f.item), next, waiting };
  }
  return { items: out.map((f) => f.item), next };
}

/** Index entries one indexed list round reads at most. */
const INDEXED_ROUND_MAX_PAGES = 8;
/** Response budget for encrypted boxes. Clients follow the same cursor when the byte limit wins. */
const INDEXED_LIST_BOX_BUDGET = 4 * 1024 * 1024;

/**
 * The indexed list: the same answer as the page scan (oldest first, same cursor, same `waiting`),
 * read through the index. Each round reads at most INDEXED_ROUND_MAX_PAGES entries and those pages,
 * and a list runs at most LIST_MAX_ROUNDS rounds, so its cost does not depend on the backlog.
 */
async function listMailboxIndexed(
  db: Firestore,
  recipient: string,
  options: MailboxListOptions,
): Promise<MailboxListResult> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(options.receiptDownload ? 500 : 200, Math.floor(options.limit)));
  const want = limit + 1;
  const cursor = decodeCursor(options.afterId);
  const found: { item: MailboxItem; at: ListCursor }[] = [];
  let startKey: { key: string; inclusive: boolean } | null = cursor === null
    ? null
    : { key: mailboxIndexKey(cursor.createdAtMs, cursor.pageId), inclusive: true };
  let pageLimit = Math.min(want, LIST_FIRST_ROUND_PAGES);
  let pagesRead = 0;
  let boxBytes = 0;
  let hasMoreItems = false;
  let exhausted = false;
  let lastScanned: ListCursor | null = null;
  for (let round = 0; round < LIST_MAX_ROUNDS && !hasMoreItems; round += 1) {
    // A fresh reference per round: a query is never built on a reused one.
    let query: FirebaseFirestore.Query = mailboxIndexCollection(db, recipient);
    if (options.verifiedAgentCopiesOnly) query = query.where('agent_transit', '==', true);
    query = query.orderBy(FieldPath.documentId()).limit(pageLimit);
    if (startKey !== null) query = startKey.inclusive ? query.startAt(startKey.key) : query.startAfter(startKey.key);
    const entries = await query.get();
    const refs = entries.docs.map((entry) => indexedPageRef(db, entry.data()));
    const pages = refs.length > 0 ? await db.getAll(...refs) : [];
    const stale: FirebaseFirestore.DocumentReference[] = [];
    entries.docs.forEach((entry, i) => {
      const createdAtMs = Number(entry.data().created_at_ms);
      const pageId = String(entry.data().page_id ?? '');
      lastScanned = { createdAtMs: Number.isSafeInteger(createdAtMs) ? createdAtMs : 0, pageId, n: PAGE_END_N };
      const snap = pages[i];
      const read = snap?.exists ? readMailboxPage(pageId, snap.data()) : null;
      if (read === null || read.page.to !== recipient || read.page.created_at_ms !== createdAtMs) {
        stale.push(entry.ref);
        return;
      }
      const page = read.page;
      if (mailboxPageExpired(page, nowMs)) return;
      if (options.verifiedAgentCopiesOnly && (read.legacy || page.agent_expires_at_ms === undefined ||
          entry.get('agent_transit') !== true)) return;
      for (const it of page.items) {
        if (cursor !== null && pageId === cursor.pageId && it.n <= cursor.n) continue;
        const box = mailboxBox(it, options);
        const bytes = Buffer.byteLength(box.box);
        if (hasMoreItems || found.length >= limit || (found.length > 0 && boxBytes + bytes > INDEXED_LIST_BOX_BUDGET)) {
          hasMoreItems = true;
          break;
        }
        boxBytes += bytes;
        found.push({
          item: {
            id: read.legacy ? page.id : mailboxPageItemId(page.id, it.n),
            to: page.to,
            pe_id: it.pe_id,
            ...box,
            from_device: page.from_device,
            from_actor: page.from_actor,
            batch_hash: page.batch_hash,
            created_at_ms: page.created_at_ms,
            // Installed receivers use this wire flag to acknowledge a locally stored copy.
            ...(options.receiptDownload ? { agent_transit: true as const } : {}),
          },
          at: { createdAtMs: page.created_at_ms, pageId: page.id, n: it.n },
        });
      }
    });
    // An entry whose page is gone (expired, or deleted with its sender's account) is dropped so it is
    // never read again, and its items leave the head's count with it.
    if (stale.length > 0) {
      await db.runTransaction(async txn => {
        // A sender can restage a page while the list is running. Check it again before removing
        // its entry, and use the current entry count in case an acknowledgement changed it.
        const entries = await Promise.all(stale.map(ref => txn.get(ref)));
        const pages = await Promise.all(entries.map(entry => {
          const data = entry.data();
          return data ? txn.get(indexedPageRef(db, data)) : null;
        }));
        let gone = 0;
        for (const [i, entry] of entries.entries()) {
          const stored = pages[i];
          if (!entry.exists || stored === null) continue;
          const page = readMailboxPage(stored.id, stored.data());
          if (page?.page.to === recipient && page.page.created_at_ms === entry.data()?.created_at_ms) continue;
          txn.delete(stale[i]);
          const items = Number(entry.data()?.items);
          if (Number.isSafeInteger(items) && items > 0) gone += items;
        }
        if (gone > 0) txn.set(mailboxHeadRef(db, recipient), { waiting: FieldValue.increment(-gone) }, { merge: true });
      }).catch(() => undefined);
    }
    pagesRead += entries.docs.length;
    if (entries.docs.length < pageLimit) {
      exhausted = true;
      break;
    }
    const last = entries.docs[entries.docs.length - 1];
    startKey = { key: last.id, inclusive: false };
    const perPage = Math.max(1, found.length / Math.max(1, pagesRead));
    pageLimit = Math.max(1, Math.min(INDEXED_ROUND_MAX_PAGES, Math.ceil((want - found.length) / perPage) + 1));
  }

  let next: string | null = null;
  if (hasMoreItems) {
    next = encodeCursor(found[found.length - 1].at);
  } else if (!exhausted && lastScanned !== null) {
    next = encodeCursor(lastScanned);
  }
  const checkpoint = options.receiptDownload
    ? { resume: next ?? (lastScanned === null ? options.afterId ?? null : encodeCursor(lastScanned)) }
    : {};
  if (cursor === null) {
    if (next === null) return { items: found.map((f) => f.item), next, waiting: found.length, ...checkpoint };
    const head = await mailboxHeadRef(db, recipient).get();
    const counted = Number(head.data()?.waiting);
    const waiting = Number.isSafeInteger(counted) && counted >= found.length ? counted : found.length;
    return { items: found.map((f) => f.item), next, waiting, ...checkpoint };
  }
  return { items: found.map((f) => f.item), next, ...checkpoint };
}

/** Pages one count reads per round (each holds up to ~0.7 MB of boxes; kept small to bound memory). */
const COUNT_PAGES_PER_ROUND = 10;
/** Pages one count reads at most; past this the count is a floor. */
const COUNT_MAX_PAGES = 1_000;

/** Every item waiting for `recipient` (a floor past COUNT_MAX_PAGES pages). Reads each page once. */
export async function countMailbox(db: Firestore, recipient: string, nowMs = Date.now()): Promise<number> {
  const base = db.collection(PE_MAILBOX_COLLECTION)
    .where('to', '==', recipient)
    .orderBy('created_at_ms', 'asc')
    .orderBy('id', 'asc');
  let total = 0;
  let pages = 0;
  let start: { createdAtMs: number; id: string } | null = null;
  while (pages < COUNT_MAX_PAGES) {
    let query = base.limit(COUNT_PAGES_PER_ROUND);
    if (start !== null) query = query.startAfter(start.createdAtMs, start.id);
    const snap = await query.get();
    for (const doc of snap.docs) {
      const read = readMailboxPage(doc.id, doc.data());
      if (read !== null && !mailboxPageExpired(read.page, nowMs)) total += read.page.items.length;
      const createdAtMs = read?.page.created_at_ms ?? Number(doc.get('created_at_ms'));
      start = { createdAtMs: Number.isSafeInteger(createdAtMs) ? createdAtMs : 0, id: doc.id };
    }
    pages += snap.docs.length;
    if (snap.docs.length < COUNT_PAGES_PER_ROUND) break;
  }
  return total;
}

/** Parse an item id into its page and position; `n` null = a pre-page item doc (the id is the doc id). */
function parseItemId(id: string): { pageId: string; n: number | null } | null {
  const dot = id.indexOf('.');
  if (dot < 0) return PAGE_ID.test(id) ? { pageId: id, n: null } : null;
  const pageId = id.slice(0, dot);
  const nText = id.slice(dot + 1);
  if (!PAGE_ID.test(pageId) || !/^\d{1,6}$/.test(nText)) return null;
  return { pageId, n: Number(nText) };
}

/**
 * The recipient filed these in its own storage: drop them. Only its own items can be dropped: a
 * page addressed to anyone else, an unknown id or a malformed one is ignored (not counted). A page
 * left empty is deleted; otherwise only the acknowledged items leave it.
 */
export async function ackMailbox(
  db: Firestore, recipient: string, ids: readonly string[], agentTransitOnly = false,
): Promise<number> {
  const byPage = new Map<string, { legacy: boolean; ns: Set<number> }>();
  for (const raw of new Set(ids.slice(0, 500).map(String))) {
    const parsed = parseItemId(raw);
    if (parsed === null) continue;
    let entry = byPage.get(parsed.pageId);
    if (entry === undefined) {
      entry = { legacy: false, ns: new Set() };
      byPage.set(parsed.pageId, entry);
    }
    if (parsed.n === null) entry.legacy = true;
    else entry.ns.add(parsed.n);
  }

  const dropPage = (pageId: string, wanted: { legacy: boolean; ns: Set<number> }): Promise<number> => {
    return db.runTransaction(async (txn) => {
      const regular = db.collection(PE_MAILBOX_COLLECTION).doc(pageId);
      const agent = db.collection(PE_AGENT_MAILBOX_COLLECTION).doc(pageId);
      // The native agent-only receipt needs both shelves. Read them together; a regular
      // copy still takes precedence if a legacy move left both documents present.
      const [regularSnap, agentSnap] = await Promise.all([
        txn.get(regular),
        agentTransitOnly ? txn.get(agent) : undefined,
      ]);
      const ref = regularSnap.exists ? regular : agent;
      const snap = regularSnap.exists ? regularSnap : agentSnap ?? await txn.get(agent);
      if (!snap.exists) return 0;
      const read = readMailboxPage(pageId, snap.data());
      if (read === null || read.page.to !== recipient) return 0;
      if (agentTransitOnly && (ref !== agent || read.legacy || read.page.agent_expires_at_ms === undefined)) return 0;
      // Preserve the migration census if an installed client receives an old page before the worker.
      const originRef = read.page.agent_expires_at_ms === undefined
        ? rawPrivateFirestore(db).collection(PE_MAILBOX_ORIGIN_MIGRATION).doc(pageId) : undefined;
      const origin = originRef && !(await txn.get(originRef)).exists
        ? migrationOrigin(read.page, await readMailboxOrigin(txn, db, read.page), true) : undefined;
      if (read.legacy) {
        if (!wanted.legacy) return 0;
        const prior = await readMailboxIndexEntryInTxn(txn, db, recipient, read.page.created_at_ms, pageId);
        if (originRef && origin) txn.create(originRef, origin);
        txn.delete(ref);
        if (read.page.agent_expires_at_ms !== undefined) txn.delete(db.collection(PE_MAILBOX_EXPIRIES).doc(pageId));
        indexMailboxPageInTxn(txn, db, { recipient, pageId, createdAtMs: read.page.created_at_ms, items: 0 },
          prior, { bumpVersion: false });
        return 1;
      }
      const keep = read.page.items.filter((it) => !wanted.ns.has(it.n));
      const dropped = read.page.items.length - keep.length;
      if (dropped === 0) return 0;
      const ackRef = db.collection(PE_MAILBOX_ACKS_COLLECTION).doc(pageId);
      const batchRef = db.collection(METER_BATCHES_COLLECTION).doc(read.page.batch_hash);
      const [ack, prior, batchSnap] = await Promise.all([
        txn.get(ackRef),
        readMailboxIndexEntryInTxn(txn, db, recipient, read.page.created_at_ms, pageId),
        keep.length === 0 ? txn.get(batchRef) : undefined,
      ]);
      const batch = batchSnap?.data();
      const canExpireBatch = batch?.per_batch_pricing === true && batch.anchored === true && batch.settlement_complete === true
        && !await batchHasWaitingMailboxPage(txn, db, read.page.batch_hash, pageId);
      const ns = [...new Set<number>([
        ...((ack.data()?.ns ?? []) as number[]),
        ...read.page.items.filter(it => wanted.ns.has(it.n)).map(it => it.n),
      ])].sort((a, b) => a - b);
      if (originRef && origin) txn.create(originRef, origin);
      txn.set(ackRef, { id: pageId, to: recipient, from_device: read.page.from_device,
        from_actor: read.page.from_actor, batch_hash: read.page.batch_hash, ns });
      if (canExpireBatch) {
        txn.update(batchRef, { expire_at: expireAt(Date.now() + METER_SETTLED_CLAIM_LIFETIME_MS) });
      }
      if (keep.length === 0) {
        txn.delete(ref);
        if (read.page.agent_expires_at_ms !== undefined) txn.delete(db.collection(PE_MAILBOX_EXPIRIES).doc(pageId));
      } else {
        txn.update(ref, { items: keep });
      }
      indexMailboxPageInTxn(txn, db, { recipient, pageId, createdAtMs: read.page.created_at_ms, items: keep.length, agentTransit: ref === agent },
        prior, { bumpVersion: false });
      return dropped;
    });
  };

  let dropped = 0;
  const entries = [...byPage];
  for (let i = 0; i < entries.length; i += ACK_CONCURRENCY) {
    const counts = await Promise.all(entries.slice(i, i + ACK_CONCURRENCY).map(([pageId, wanted]) => dropPage(pageId, wanted)));
    dropped += counts.reduce((t, c) => t + c, 0);
  }
  return dropped;
}

/** Remove expired copies and their index entries together, even if Firestore TTL ran first. */
export async function sweepExpiredAgentMailbox(db: Firestore, nowMs: number): Promise<{ removed: number; more: boolean }> {
  const limit = 400;
  const due = await db.collection(PE_MAILBOX_EXPIRIES)
    .where('agent_expires_at_ms', '<=', nowMs).orderBy('agent_expires_at_ms').limit(limit).get();
  let removed = 0;
  for (let start = 0; start < due.docs.length; start += ACK_CONCURRENCY) {
    const swept = await Promise.all(due.docs.slice(start, start + ACK_CONCURRENCY).map(({ ref, id }) =>
      db.runTransaction(async (txn) => {
        const event = (await txn.get(ref)).data();
        const expiresAtMs = agentMailboxExpiry(event);
        if (expiresAtMs === undefined || expiresAtMs > nowMs) return false;
        const headId = event?.mailbox_head;
        const createdAtMs = event?.created_at_ms;
        if (typeof headId !== 'string' || !/^[a-f0-9]{64}$/.test(headId)
          || typeof createdAtMs !== 'number' || !Number.isSafeInteger(createdAtMs)) {
          throw new Error('invalid_agent_mailbox_expiry');
        }
        const pageRef = db.collection(event?.regular === true ? PE_MAILBOX_COLLECTION : PE_AGENT_MAILBOX_COLLECTION).doc(id);
        const indexRef = mailboxIndexByHead(db, headId).doc(mailboxIndexKey(createdAtMs, id));
        const [stored, entry] = await Promise.all([txn.get(pageRef), txn.get(indexRef)]);
        const page = readMailboxPage(id, stored.data())?.page;
        if (stored.exists && (!page || page.created_at_ms !== createdAtMs
          || mailboxHeadId(page.to) !== headId || page.agent_expires_at_ms !== expiresAtMs)) {
          throw new Error('agent_mailbox_expiry_page_mismatch');
        }
        if (stored.exists) txn.delete(pageRef);
        if (entry.exists) {
          const count = entry.get('items');
          if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) {
            throw new Error('invalid_agent_mailbox_expiry_count');
          }
          txn.delete(indexRef);
          txn.set(db.collection(PE_MAILBOX_HEADS).doc(headId), { waiting: FieldValue.increment(-count) }, { merge: true });
        }
        txn.delete(ref);
        return true;
      }),
    ));
    removed += swept.filter(Boolean).length;
  }
  return { removed, more: due.size === limit };
}

/** Apply the original delivery deadline to all queued pages and retain sender replay where proved. */
export async function moveLegacyAgentMail(db: Firestore): Promise<number> {
  if (!await mailboxIndexComplete(db)) return 0;
  const raw = rawPrivateFirestore(db);
  const stateRef = raw.collection('system_status').doc(OBSERVER_MAILBOX_MIGRATION);
  const state = (await stateRef.get()).data();
  if (state?.complete === true) return 0;
  const previous = typeof state?.cursor === 'string' ? state.cursor : null;
  const limit = 160;
  const base = raw.collection(PE_MAILBOX_COLLECTION).orderBy(FieldPath.documentId()).limit(limit);
  const rows = await (previous === null ? base : base.startAfter(previous)).get();
  let moved = 0;
  const move = async (row: FirebaseFirestore.QueryDocumentSnapshot): Promise<boolean> => {
    const logicalId = decodePrivateRecord(PE_MAILBOX_COLLECTION, row.id, row.data(), db).id;
    return db.runTransaction(async txn => {
      const legacy = db.collection(PE_MAILBOX_COLLECTION).doc(logicalId);
      const originRef = raw.collection(PE_MAILBOX_ORIGIN_MIGRATION).doc(logicalId);
      const [snapshot, origin] = await Promise.all([txn.get(legacy), txn.get(originRef)]);
      const read = readMailboxPage(logicalId, snapshot.data());
      if (read === null) return false;
      const { page } = read;
      if (page.items.length === 0 || !Number.isSafeInteger(page.created_at_ms) || page.created_at_ms <= 0) return false;
      const destinationRef = db.collection(PE_AGENT_MAILBOX_COLLECTION).doc(logicalId);
      const [source, head] = await Promise.all([
        readMailboxOrigin(txn, db, page),
        txn.get(mailboxHeadRef(db, page.to)),
      ]);
      const senderCanReplay = !read.legacy && source !== 'unverified' && source !== 'relay';
      const [destination, prior] = senderCanReplay ? await Promise.all([
        txn.get(destinationRef),
        readMailboxIndexEntryInTxn(txn, db, page.to, page.created_at_ms, logicalId),
      ]) : [];
      const replayable = senderCanReplay && !destination?.exists && prior?.items === page.items.length;
      if (!origin.exists) txn.create(originRef, migrationOrigin(page, source, true));
      const expiresAtMs = page.agent_expires_at_ms ?? page.created_at_ms + PE_MAILBOX_LIFETIME_MS;
      const expiry = { agent_expires_at_ms: expiresAtMs, expire_at: expireAt(expiresAtMs) };
      if (replayable) {
        txn.create(destinationRef, { ...snapshot.data(), ...expiry });
        txn.delete(legacy);
        indexMailboxPageInTxn(txn, db, {
          recipient: page.to, pageId: logicalId, createdAtMs: page.created_at_ms,
          items: page.items.length, agentTransit: true,
        }, prior ?? null, { bumpVersion: false });
      } else {
        txn.update(legacy, expiry);
      }
      // A duplicate shelf already has its own expiry event. The regular copy keeps its TTL.
      if (!destination?.exists) {
        txn.set(db.collection(PE_MAILBOX_EXPIRIES).doc(logicalId), {
          mailbox_head: mailboxHeadId(page.to), created_at_ms: page.created_at_ms,
          agent_expires_at_ms: expiresAtMs, regular: !replayable,
        });
      }
      const started: unknown = head.get('agent_delivery_started_at_ms');
      if (typeof started !== 'number' || started > page.created_at_ms) {
        txn.set(mailboxHeadRef(db, page.to), { agent_delivery_started_at_ms: page.created_at_ms }, { merge: true });
      }
      return true;
    });
  };
  for (let start = 0; start < rows.docs.length; start += 8) {
    const results = await Promise.all(rows.docs.slice(start, start + 8).map(move));
    moved += results.filter(Boolean).length;
  }
  await raw.runTransaction(async txn => {
    const current = (await txn.get(stateRef)).data();
    if (current?.complete === true || (current?.cursor ?? null) !== previous) return;
    if (rows.size < limit) txn.set(stateRef, { complete: true });
    else txn.set(stateRef, { cursor: rows.docs.at(-1)!.id });
  });
  return moved;
}

/**
 * The backfill's step for one page, in its own transaction: give a page written before the index
 * existed its entry and count. A page that already has an entry, or is gone, is left alone.
 * `apply: false` reads only (the dry run).
 */
export async function backfillMailboxIndexPage(
  db: Firestore,
  pageId: string,
  options: { readonly apply: boolean },
): Promise<{ readonly kind: 'added'; readonly items: number } | { readonly kind: 'already_indexed' | 'gone' }> {
  return db.runTransaction(async (txn) => {
    const snap = await txn.get(db.collection(PE_MAILBOX_COLLECTION).doc(pageId));
    const read = snap.exists ? readMailboxPage(pageId, snap.data()) : null;
    if (read === null || read.page.items.length === 0) return { kind: 'gone' as const };
    const entry = await readMailboxIndexEntryInTxn(txn, db, read.page.to, read.page.created_at_ms, pageId);
    if (entry !== null) return { kind: 'already_indexed' as const };
    if (options.apply) {
      indexMailboxPageInTxn(txn, db, {
        recipient: read.page.to, pageId, createdAtMs: read.page.created_at_ms, items: read.page.items.length,
      }, null, { bumpVersion: false });
    }
    return { kind: 'added' as const, items: read.page.items.length };
  });
}
