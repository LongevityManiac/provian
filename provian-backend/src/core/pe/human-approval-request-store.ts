/**
 * Firestore + push for the agent-initiated human-approval request. The pure
 * rules live in ./human-approval-request; this is the thin IO layer both routers use.
 */
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { sendPush, pruneUserTokens } from '../notifications/pushDispatcher';
import { isPrivateFirestore, privateStorageId } from '../provenance/private-store';
import { privateOrderReady, readPrivateOrderPage } from '../provenance/private-order-query';
import type { KeysetCursor } from '../pagination/keyset-cursor';
import { readRequestPage } from './request-pages';
import {
  HUMAN_APPROVAL_REQUESTS_COLLECTION,
  type HumanApprovalRequestRecord,
  type ApprovalRequestStatus,
} from './human-approval-request';

const APPROVAL_SIGNAL_HEADS = 'human_approval_signal_heads_v1';

export function approvalSignalRef(db: Pick<Firestore, 'collection'>, humanUserId: string): FirebaseFirestore.DocumentReference {
  return db.collection(APPROVAL_SIGNAL_HEADS).doc(privateStorageId(APPROVAL_SIGNAL_HEADS, humanUserId));
}

export async function writeApprovalRequest(db: Firestore, record: HumanApprovalRequestRecord): Promise<void> {
  const batch = db.batch();
  batch.set(db.collection(HUMAN_APPROVAL_REQUESTS_COLLECTION).doc(record.request_id), record);
  batch.set(approvalSignalRef(db, record.human_user_id), { version: FieldValue.increment(1) }, { merge: true });
  await batch.commit();
}

/** The head uses an opaque recipient ID and is read only under wallet authentication. */
export async function readApprovalSignal(db: Pick<Firestore, 'collection'>, humanUserId: string): Promise<number> {
  const version: unknown = (await approvalSignalRef(db, humanUserId).get()).data()?.version;
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : 0;
}

/** Pending, unexpired requests for the linked human — WITH the description text (Tier-3, this human only). */
export async function listPendingRequestsForHuman(
  db: Pick<Firestore, 'collection'>,
  humanUserId: string,
  nowMs: number,
): Promise<HumanApprovalRequestRecord[]> {
  const snap = await db.collection(HUMAN_APPROVAL_REQUESTS_COLLECTION)
    .where('human_user_id', '==', humanUserId)
    .where('status', '==', 'pending')
    .get();
  return snap.docs
    .map((d) => d.data() as HumanApprovalRequestRecord)
    .filter((r) => r.expires_at_ms > nowMs)
    .sort((a, b) => b.created_at_ms - a.created_at_ms);
}

/** An agent polling its own requests (agent-facing projection is applied by the route). */
export async function listRequestsForAgent(
  db: Pick<Firestore, 'collection'>,
  agentWalletId: string,
  status?: ApprovalRequestStatus,
): Promise<HumanApprovalRequestRecord[]> {
  let q = db.collection(HUMAN_APPROVAL_REQUESTS_COLLECTION).where('agent_wallet_id', '==', agentWalletId);
  if (status) q = q.where('status', '==', status);
  const snap = await q.get();
  return snap.docs.map((d) => d.data() as HumanApprovalRequestRecord).sort((a, b) => b.created_at_ms - a.created_at_ms);
}

export function readHumanApprovalPage(db: Firestore, user: string, now: number, cursor?: KeysetCursor) {
  return readRequestPage(db, HUMAN_APPROVAL_REQUESTS_COLLECTION, {
    partitions: [{ view: 'human_pending_expiry', values: [user, 'pending'] }],
    order: 'expires_at_ms', newerThan: now, cursor,
    previous: () => listPendingRequestsForHuman(db, user, now),
  });
}

export function readAgentApprovalPage(db: Firestore, agent: string, status?: ApprovalRequestStatus, cursor?: KeysetCursor) {
  return readRequestPage(db, HUMAN_APPROVAL_REQUESTS_COLLECTION, {
    partitions: status ? [{ view: 'agent_status_created', values: [agent, status] }] : [{ view: 'agent_created', values: [agent] }],
    order: 'created_at_ms', cursor, previous: () => listRequestsForAgent(db, agent, status),
  });
}

export async function readAgentApprovalBySubject(db: Firestore, agent: string, subject: string): Promise<HumanApprovalRequestRecord | null> {
  const collection = HUMAN_APPROVAL_REQUESTS_COLLECTION;
  if (isPrivateFirestore(db)) {
    if (!(await privateOrderReady(db, collection, 2))) throw new Error('request_order_index_unavailable');
    const [record] = await readPrivateOrderPage<HumanApprovalRequestRecord>(db, collection, 'agent_subject_created', [agent, subject], { limit: 1 });
    return record ?? null;
  }
  const snapshot = await db.collection(collection).where('agent_wallet_id', '==', agent)
    .where('subject_pe_id', '==', subject).orderBy('created_at_ms', 'desc').limit(1).get();
  return (snapshot.docs[0]?.data() as HumanApprovalRequestRecord | undefined) ?? null;
}

export type ResolveResult =
  | { ok: true; record: HumanApprovalRequestRecord }
  | { ok: false; status: number; error: string };

/**
 * Mark a request satisfied after the human's approval PE seals. Transactional +
 * ownership-guarded: only the linked human may resolve, only a pending request, and
 * the resolution is idempotent (re-resolving returns the already-satisfied record).
 */
export async function resolveApprovalRequest(
  db: FirebaseFirestore.Firestore,
  params: { requestId: string; humanUserId: string; approvalPeId: string; decision: 'approved' | 'rejected'; nowMs: number },
): Promise<ResolveResult> {
  const ref = db.collection(HUMAN_APPROVAL_REQUESTS_COLLECTION).doc(params.requestId);
  let out: ResolveResult = { ok: false, status: 404, error: 'request not found' };
  await db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    if (!snap.exists) { out = { ok: false, status: 404, error: 'request not found' }; return; }
    const rec = snap.data() as HumanApprovalRequestRecord;
    if (rec.human_user_id !== params.humanUserId) { out = { ok: false, status: 403, error: 'not your approval request' }; return; }
    if (rec.status === 'satisfied') { out = { ok: true, record: rec }; return; } // idempotent
    // A lapsed request cannot be answered: the seal-time check accepts a request
    // already satisfied by the sealing envelope, so resolving must itself require a live request.
    if (rec.status !== 'pending' || rec.expires_at_ms <= params.nowMs) {
      out = { ok: false, status: 409, error: 'approval request expired' };
      return;
    }
    const updated: HumanApprovalRequestRecord = {
      ...rec, status: 'satisfied', satisfied_by_pe_id: params.approvalPeId, decision: params.decision,
    };
    txn.set(ref, updated);
    txn.set(approvalSignalRef(db, params.humanUserId), { version: FieldValue.increment(1) }, { merge: true });
    out = { ok: true, record: updated };
  });
  return out;
}

/**
 * Seal-time read: the raw request doc, read INSIDE the PE's chain-tip transaction
 * (its read-only precondition phase), so the claim below serializes with any concurrent seal or
 * resolve of the same request. Null when absent. The caller verifies it
 * (`verifyApprovalRequestForSeal`) — this returns untrusted-shaped data.
 */
export async function readApprovalRequestInTransaction(
  txn: FirebaseFirestore.Transaction,
  db: Pick<Firestore, 'collection'>,
  requestId: string,
): Promise<unknown> {
  const snap = await txn.get(db.collection(HUMAN_APPROVAL_REQUESTS_COLLECTION).doc(requestId));
  return snap.exists ? (snap.data() ?? null) : null;
}

/**
 * Seal-time claim: mark a VERIFIED pending request satisfied by the sealing approval PE, in the
 * same transaction that commits the PE (write-only, synchronous). A second seal for the same
 * request then reads `satisfied` by another envelope and records without minting.
 */
export function claimApprovalRequestInTransaction(
  txn: FirebaseFirestore.Transaction,
  db: Pick<Firestore, 'collection'>,
  params: { requestId: string; approvalPeId: string; decision: 'approved' | 'rejected' },
): void {
  txn.update(db.collection(HUMAN_APPROVAL_REQUESTS_COLLECTION).doc(params.requestId), {
    status: 'satisfied',
    satisfied_by_pe_id: params.approvalPeId,
    decision: params.decision,
    sealed_by_pe_id: params.approvalPeId,
  });
}

/**
 * Seal-time stamp for a request the app already resolved with this envelope's own id: records the
 * sealing relay PE, so the seal check refuses every later envelope.
 */
export function stampApprovalRequestSealInTransaction(
  txn: FirebaseFirestore.Transaction,
  db: Pick<Firestore, 'collection'>,
  params: { requestId: string; approvalPeId: string },
): void {
  txn.update(db.collection(HUMAN_APPROVAL_REQUESTS_COLLECTION).doc(params.requestId), {
    sealed_by_pe_id: params.approvalPeId,
  });
}

/** Best-effort FCM to the linked human. Never throws — the app also polls the pending list. */
export async function pushApprovalRequestToHuman(
  db: FirebaseFirestore.Firestore,
  humanUserId: string,
  record: HumanApprovalRequestRecord,
): Promise<void> {
  try {
    const userSnap = await db.collection('users').doc(humanUserId).get();
    const tokens = (userSnap.exists ? (userSnap.data()?.fcm_tokens as string[] | undefined) : undefined) ?? [];
    if (tokens.length === 0) return;
    const result = await sendPush(tokens, {
      tokenLanguages: userSnap.data()?.push_languages,
      title: 'Approval requested',
      // Never the description text in a push payload — only that a request exists.
      body: 'An agent is asking you to approve an action. Tap to review.',
      data: { type: 'human_approval_request', request_id: record.request_id, agent_wallet_id: record.agent_wallet_id },
    });
    console.info(JSON.stringify({ event: 'approval_push_dispatch', request_id: record.request_id,
      accepted: result.successCount, failed: result.failureCount }));
    await pruneUserTokens(db, humanUserId, result.invalidTokens);
  } catch (err) {
    console.error('[ApprovalRequest] push failed (non-fatal):', err);
  }
}
