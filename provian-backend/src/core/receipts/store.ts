/**
 * WORK RECEIPTS — what the relay keeps. Every collection is in the private store (encrypted at
 * rest): an upload can hold readable acts until it is published, and an answer holds an email's hash.
 */
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { RECEIPT_MAX_ANSWERS, type ReceiptAnswerEntry, type ReceiptAnswerKind, type ReceiptPrivate } from '../meter/receipt-wire';

export const WORK_RECEIPTS_COLLECTION = 'work_receipts_v1';
/** Uploaded parts, kept until the receipt is published or the draft expires. */
export const WORK_RECEIPT_PARTS_COLLECTION = 'work_receipt_parts_v1';
/** The published evidence's acts and batches, in pieces below Firestore's document limit. */
export const WORK_RECEIPT_CHUNKS_COLLECTION = 'work_receipt_chunks_v1';
export const WORK_RECEIPT_ANSWERS_COLLECTION = 'work_receipt_answers_v1';

export const RECEIPT_ID = /^rcp_[0-9a-f]{32}$/;

/** A refusal the API answers as `{ error: reason }`. */
export class ReceiptError extends Error {
  constructor(readonly status: number, readonly reason: string, readonly acts?: readonly string[]) {
    super(reason);
    this.name = 'ReceiptError';
  }
}

export interface ReceiptRow {
  readonly schema: 'work-receipt/v1';
  readonly receipt_id: string;
  readonly digest: string;
  readonly status: 'draft' | 'confirming' | 'confirmed';
  readonly issuer_address: string;
  readonly issuer_kind: 'person' | 'agent';
  /** The issuer's wallet record and its account id on the meter. */
  readonly wallet_id: string;
  readonly actor_id: string;
  readonly receipt_json: string;
  readonly signature: string;
  readonly burn_id: string;
  readonly burn_tx: string;
  readonly burn_atomic: string;
  readonly created_at_ms: number;
  /** sha256 of the upload token; a draft only. */
  readonly token_sha256?: string;
  /** A draft only: it can't be published after this, and the next sweep deletes it. */
  readonly draft_until_ms?: number;
  /** Published only. */
  readonly burn_token?: string;
  readonly statement?: string;
  readonly signer_jwk?: Readonly<Record<string, unknown>>;
  readonly chunk_set?: string;
  readonly act_chunks?: number;
  readonly batch_chunks?: number;
  readonly published_at_ms?: number;
  /** The one approval that minted, or was sealed as such. */
  readonly approval?: { readonly answer_id: string; readonly pe_id: string };
}

export interface ReceiptAnswerRow {
  readonly schema: 'work-receipt-answer/v1';
  readonly answer_id: string;
  readonly receipt_id: string;
  readonly digest: string;
  readonly answer: ReceiptAnswerKind;
  readonly lines?: readonly number[];
  readonly sealed: ReceiptPrivate;
  readonly email_commitment: string;
  /** sha256 of the lowercased address, and the form a code host's verified addresses are kept in. */
  readonly email_sha256: string;
  readonly forge_email_sha256: string | null;
  /** The relay already knew the address as the receipt owner's when the code was sent. */
  readonly shares_owner: boolean;
  readonly status: 'pending' | 'confirmed';
  readonly code_sha256: string;
  readonly code_salt: string;
  readonly code_sent_at_ms: number;
  readonly code_expires_at_ms: number;
  readonly attempts: number;
  readonly statement?: string;
  readonly answered_at_ms?: number;
  readonly expire_at?: FirebaseFirestore.Timestamp;
}

export async function readReceiptRow(db: Firestore, receiptId: string): Promise<ReceiptRow | null> {
  if (!RECEIPT_ID.test(receiptId)) return null;
  const snap = await db.collection(WORK_RECEIPTS_COLLECTION).doc(receiptId).get();
  return snap.exists ? (snap.data() as unknown as ReceiptRow) : null;
}

/** A receipt anyone may read. A draft answers as if it did not exist. */
export async function readPublished(db: Firestore, receiptId: string): Promise<ReceiptRow> {
  const row = await readReceiptRow(db, receiptId);
  if (row === null || row.status === 'draft') throw new ReceiptError(404, 'receipt_not_found');
  return row;
}

/**
 * The confirmed answers a receipt carries, oldest first. Past the format's limit the newest stand,
 * with the approval that sealed an act always among them, so nobody can crowd a client's answer out.
 */
export async function readAnswers(db: Firestore, row: Pick<ReceiptRow, 'receipt_id' | 'approval'>): Promise<ReceiptAnswerEntry[]> {
  const snap = await db.collection(WORK_RECEIPT_ANSWERS_COLLECTION).where('receipt_id', '==', row.receipt_id).get();
  const all = snap.docs.map((d) => d.data() as unknown as ReceiptAnswerRow)
    .filter((a): a is ReceiptAnswerRow & { statement: string } => a.status === 'confirmed' && typeof a.statement === 'string')
    .sort((a, b) => (a.answered_at_ms ?? 0) - (b.answered_at_ms ?? 0) || (a.answer_id < b.answer_id ? -1 : 1));
  const newest = all.slice(-RECEIPT_MAX_ANSWERS);
  const approval = all.find((a) => a.answer_id === row.approval?.answer_id);
  const kept = approval === undefined || newest.includes(approval) ? newest : [approval, ...newest.slice(1)];
  return kept.map((a) => ({ statement: a.statement, sealed: a.sealed }));
}

type ChunkKind = 'acts' | 'batches';
const chunkId = (set: string, kind: ChunkKind, i: number): string => `${set}.${kind}.${i}`;
/** Characters of JSON per piece. The store compresses and encrypts it, well under 1 MiB. */
const CHUNK_CHARS = 400_000;

function split(items: readonly unknown[]): unknown[][] {
  const out: unknown[][] = [];
  let size = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const chars = JSON.stringify(item).length;
    if (size + chars > CHUNK_CHARS) {
      out.push([]);
      size = 0;
    }
    out[out.length - 1].push(item);
    size += chars;
  }
  return out;
}

export async function writeChunks(db: Firestore, receiptId: string, set: string, kind: ChunkKind, items: readonly unknown[]): Promise<number> {
  const pieces = split(items);
  for (let i = 0; i < pieces.length; i += 1) {
    await db.collection(WORK_RECEIPT_CHUNKS_COLLECTION).doc(chunkId(set, kind, i))
      .set({ receipt_id: receiptId, json: JSON.stringify(pieces[i]) });
  }
  return pieces.length;
}

/** One piece as it is kept: the text of a JSON array. */
export async function readChunkText(db: Firestore, set: string, kind: ChunkKind, i: number): Promise<string> {
  const snap = await db.collection(WORK_RECEIPT_CHUNKS_COLLECTION).doc(chunkId(set, kind, i)).get();
  if (!snap.exists) throw new Error('receipt_chunk_missing');
  return (snap.data() as { json: string }).json;
}

export async function readChunk(db: Firestore, set: string, kind: ChunkKind, i: number): Promise<unknown[]> {
  return JSON.parse(await readChunkText(db, set, kind, i)) as unknown[];
}

export async function rewriteChunk(db: Firestore, receiptId: string, set: string, kind: ChunkKind, i: number, items: readonly unknown[]): Promise<void> {
  await db.collection(WORK_RECEIPT_CHUNKS_COLLECTION).doc(chunkId(set, kind, i))
    .set({ receipt_id: receiptId, json: JSON.stringify(items) });
}

async function deleteWhere(db: Firestore, collection: string, receiptId: string, keep: (id: string) => boolean = () => false): Promise<number> {
  const snap = await db.collection(collection).where('receipt_id', '==', receiptId).get();
  const gone = snap.docs.filter((d) => !keep(d.id));
  await Promise.all(gone.map((d) => d.ref.delete()));
  return gone.length;
}

export async function deleteParts(db: Firestore, receiptId: string): Promise<void> {
  await deleteWhere(db, WORK_RECEIPT_PARTS_COLLECTION, receiptId);
}

/** Pieces an abandoned or beaten publish left behind. */
export async function deleteOtherChunks(db: Firestore, receiptId: string, liveSet: string): Promise<void> {
  await deleteWhere(db, WORK_RECEIPT_CHUNKS_COLLECTION, receiptId, (id) => id.startsWith(`${liveSet}.`));
}

/** Pieces written by a publish that did not go through. */
export async function deleteChunkSet(db: Firestore, receiptId: string, set: string): Promise<void> {
  await deleteWhere(db, WORK_RECEIPT_CHUNKS_COLLECTION, receiptId, (id) => !id.startsWith(`${set}.`));
}

/** Longer than any request runs, so a publish that began before the draft's time was up has ended. */
const SWEEP_AFTER_MS = 3_600_000;

/** Delete drafts past their time with every piece kept for them. */
export async function deleteExpiredDrafts(db: Firestore, now: number): Promise<number> {
  const drafts = await db.collection(WORK_RECEIPTS_COLLECTION).where('status', '==', 'draft').get();
  let deleted = 0;
  const expired = (row: ReceiptRow | undefined): boolean => row?.status === 'draft' && (row.draft_until_ms ?? 0) + SWEEP_AFTER_MS <= now;
  for (const doc of drafts.docs) {
    const row = doc.data() as unknown as ReceiptRow;
    if (!expired(row)) continue;
    // It takes no more parts and can't publish, so its pieces go first and the row last: a stop in
    // between leaves the row for the next sweep to find them by.
    for (const c of [WORK_RECEIPT_PARTS_COLLECTION, WORK_RECEIPT_CHUNKS_COLLECTION]) await deleteWhere(db, c, doc.id);
    deleted += await db.runTransaction(async (txn) => {
      const current = (await txn.get(doc.ref)).data() as unknown as ReceiptRow | undefined;
      if (!expired(current) || current?.token_sha256 !== row.token_sha256) return 0;
      txn.delete(doc.ref);
      return 1;
    });
  }
  return deleted;
}

/** Remove a receipt and everything kept for it: its burn failed finality, or its owner's account is deleted. */
export async function deleteReceipt(db: Firestore, receiptId: string): Promise<number> {
  let deleted = 0;
  for (const c of [WORK_RECEIPT_PARTS_COLLECTION, WORK_RECEIPT_CHUNKS_COLLECTION, WORK_RECEIPT_ANSWERS_COLLECTION]) {
    deleted += await deleteWhere(db, c, receiptId);
  }
  const ref = db.collection(WORK_RECEIPTS_COLLECTION).doc(receiptId);
  if ((await ref.get()).exists) {
    await ref.delete();
    deleted += 1;
  }
  return deleted;
}

/** One receipt of a deleted account at a time. True when there may be more. */
export async function deleteReceiptPage(db: Firestore, walletId: string, guard: (txn: Transaction) => Promise<void>): Promise<boolean> {
  const next = (await db.collection(WORK_RECEIPTS_COLLECTION).where('wallet_id', '==', walletId).limit(1).get()).docs[0];
  if (next === undefined) return false;
  await db.runTransaction(guard);
  await deleteReceipt(db, next.id);
  return true;
}

export async function deleteReceiptsWhere(db: Firestore, field: 'wallet_id' | 'burn_id', value: string): Promise<number> {
  const snap = await db.collection(WORK_RECEIPTS_COLLECTION).where(field, '==', value).get();
  let deleted = 0;
  for (const doc of snap.docs) deleted += await deleteReceipt(db, doc.id);
  return deleted;
}
