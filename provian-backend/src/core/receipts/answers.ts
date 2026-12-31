/**
 * WORK RECEIPTS — a client's answer.
 *
 * The client needs no account and no wallet. The relay sends a code to the address and the code
 * comes back: that is the whole evidence. No request can say on a client's behalf that they
 * answered, whoever sends it.
 *
 * The words and the address are encrypted by the client's browser under the link's key, so the relay
 * keeps ciphertext, two hashes of the address (to recognise the owner's own) and what it signed.
 *
 * The first approval from someone the relay doesn't know to be the owner mints once, to whoever did
 * the work. The receipt records which answer that was in the same commit as the act.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { PeGenerationDeps } from '../agent-bank/pe-utils';
import { generatePE } from '../agent-bank/pe-utils';
import { provenEmailHash } from '../agent-attribution/author-mappings';
import { PVT_BURN_RECORDS_COLLECTION } from '../commons/burn-consumption';
import {
  receiptEmailCommitmentOf, receiptSealedDigestOf, receiptSealedOk, RECEIPT_ANSWER_TYP, RECEIPT_ISS, RECEIPT_MAX_ANSWERS,
  type Receipt, type ReceiptAnswer, type ReceiptAnswerEntry, type ReceiptAnswerKind,
} from '../meter/receipt-wire';
import { signCompactJws } from '../presentation/signer';
import { receiptSigner } from './publish';
import { emailBelongsToOwner } from './same-owner';
import {
  readPublished, ReceiptError, WORK_RECEIPTS_COLLECTION, WORK_RECEIPT_ANSWERS_COLLECTION, type ReceiptAnswerRow, type ReceiptRow,
} from './store';

export const ANSWER_CODE_LIFETIME_MS = 15 * 60_000;
export const ANSWER_CODE_ATTEMPTS = 5;
/** A repeated request inside this window gets the same answer id and no second email. */
const RESEND_AFTER_MS = 60_000;
const KINDS: readonly ReceiptAnswerKind[] = ['approved', 'milestone_accepted', 'questioned'];
const EMAIL = /^[^\s@"<>,;:\\()[\]]{1,64}@[a-z0-9](?:[a-z0-9.-]{0,250}[a-z0-9])?\.[a-z]{2,63}$/;

export interface AnswerDeps extends PeGenerationDeps {
  readonly db: Firestore;
  readonly sendCode: (to: string, code: string, about: { receiptId: string; answer: ReceiptAnswerKind; minutes: number }, language: unknown) => Promise<boolean>;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export interface AnswerRequest {
  readonly email: string;
  readonly email_salt: string;
  readonly answer: ReceiptAnswerKind;
  readonly lines?: readonly number[];
  readonly sealed: ReceiptAnswerRow['sealed'];
  readonly language?: unknown;
}

/** The request's shape alone, so a malformed one costs no email allowance. */
export function parseAnswerRequest(body: unknown): AnswerRequest {
  const b = isRec(body) ? body : {};
  const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
  if (email.length > 254 || !EMAIL.test(email) || email.includes('..')) throw new ReceiptError(400, 'email_invalid');
  if (typeof b.email_salt !== 'string' || !/^[0-9a-f]{32}$/.test(b.email_salt) || !(KINDS as readonly unknown[]).includes(b.answer)
    || !receiptSealedOk(b.sealed)) throw new ReceiptError(400, 'answer_malformed');
  const lines = b.lines;
  if (lines !== undefined && (!Array.isArray(lines) || lines.length < 1 || lines.length > 100
    || !lines.every((n) => Number.isSafeInteger(n)) || new Set(lines).size !== lines.length)) throw new ReceiptError(400, 'answer_malformed');
  if (lines !== undefined && b.answer !== 'questioned') throw new ReceiptError(400, 'lines_only_with_a_question');
  return {
    email, email_salt: b.email_salt, answer: b.answer as ReceiptAnswerKind, sealed: b.sealed, language: b.language,
    ...(lines !== undefined ? { lines: [...lines as number[]].sort((x, y) => x - y) } : {}),
  };
}

/** Send a code to the client. The same request again keeps its answer id. */
export async function startAnswer(deps: AnswerDeps, receiptId: string, request: AnswerRequest): Promise<{ answer_id: string; code_sent: true; expires_at_ms: number }> {
  const { db } = deps;
  const row = await readPublished(db, receiptId);
  const receipt = JSON.parse(row.receipt_json) as Receipt;
  if (request.lines?.some((n) => !receipt.lines.some((l) => l.n === n))) throw new ReceiptError(400, 'line_not_found');
  if (request.answer === 'milestone_accepted' && receipt.scope.milestone_ref === undefined) throw new ReceiptError(400, 'receipt_has_no_milestone');
  const commitment = receiptEmailCommitmentOf(request.email, request.email_salt);
  const answerId = `ans_${sha256([receiptId, commitment, request.answer, (request.lines ?? []).join(','), receiptSealedDigestOf(request.sealed)].join('\n')).slice(0, 32)}`;
  const hashes = { email_sha256: sha256(request.email), forge_email_sha256: provenEmailHash(request.email) };
  const sharesOwner = await emailBelongsToOwner(db, row, hashes, request.email);
  const now = (deps.now ?? Date.now)();
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const salt = randomBytes(16).toString('hex');
  const ref = db.collection(WORK_RECEIPT_ANSWERS_COLLECTION).doc(answerId);
  const pending: ReceiptAnswerRow = {
    schema: 'work-receipt-answer/v1', answer_id: answerId, receipt_id: receiptId, digest: row.digest, answer: request.answer,
    ...(request.lines !== undefined ? { lines: request.lines } : {}), sealed: request.sealed, email_commitment: commitment,
    ...hashes, shares_owner: sharesOwner, status: 'pending',
    code_sha256: sha256(`${salt}${code}`), code_salt: salt, code_sent_at_ms: now, code_expires_at_ms: now + ANSWER_CODE_LIFETIME_MS, attempts: 0,
    expire_at: Timestamp.fromMillis(now + 24 * 3_600_000),
  };
  const held = await db.runTransaction(async (txn): Promise<number | null> => {
    const prior = (await txn.get(ref)).data() as unknown as ReceiptAnswerRow | undefined;
    if (prior?.status === 'confirmed') throw new ReceiptError(409, 'already_answered');
    if (prior !== undefined && now - prior.code_sent_at_ms < RESEND_AFTER_MS) return prior.code_expires_at_ms;
    txn.set(ref, pending as unknown as FirebaseFirestore.DocumentData);
    return null;
  });
  if (held !== null) return { answer_id: answerId, code_sent: true, expires_at_ms: held };
  if (!await deps.sendCode(request.email, code, { receiptId, answer: request.answer, minutes: ANSWER_CODE_LIFETIME_MS / 60_000 }, request.language)) {
    // Nothing was delivered, so the next try must send at once.
    await db.runTransaction(async (txn) => {
      if (((await txn.get(ref)).data() as unknown as ReceiptAnswerRow | undefined)?.code_salt === salt) txn.delete(ref);
    });
    throw new ReceiptError(503, 'email_not_sent');
  }
  return { answer_id: answerId, code_sent: true, expires_at_ms: pending.code_expires_at_ms };
}

/** Count the attempt and compare. A right code stays good for a repeat of the same request. */
async function takeCode(db: Firestore, receiptId: string, answerId: string, code: string, now: number): Promise<ReceiptAnswerRow> {
  const ref = db.collection(WORK_RECEIPT_ANSWERS_COLLECTION).doc(answerId);
  const result = await db.runTransaction(async (txn): Promise<ReceiptAnswerRow | 'code_wrong' | 'code_expired' | 'answer_not_found' | 'too_many_attempts'> => {
    const row = (await txn.get(ref)).data() as unknown as ReceiptAnswerRow | undefined;
    if (row === undefined || row.receipt_id !== receiptId) return 'answer_not_found';
    if (row.attempts >= ANSWER_CODE_ATTEMPTS) return 'too_many_attempts';
    if (row.status === 'pending' && row.code_expires_at_ms <= now) return 'code_expired';
    if (timingSafeEqual(Buffer.from(sha256(`${row.code_salt}${code}`), 'hex'), Buffer.from(row.code_sha256, 'hex'))) return row;
    txn.update(ref, { attempts: row.attempts + 1 });
    return 'code_wrong';
  });
  if (typeof result === 'string') {
    throw new ReceiptError(result === 'answer_not_found' ? 404 : result === 'too_many_attempts' ? 429 : result === 'code_expired' ? 410 : 403, result);
  }
  return result;
}

class AnotherApprovalFirst extends Error {}

export interface ConfirmedAnswer extends ReceiptAnswerEntry {
  readonly answer_id: string;
  /** The act this approval sealed for whoever did the work, or null when it sealed none. */
  readonly pe_id: string | null;
}

/** The code came back: sign the answer, and seal the first approval as an act of work. */
export async function confirmAnswer(deps: AnswerDeps, receiptId: string, answerId: string, body: unknown): Promise<ConfirmedAnswer> {
  const { db } = deps;
  const given = isRec(body) ? body : {};
  if (typeof given.code !== 'string' || !/^\d{6}$/.test(given.code) || !/^ans_[0-9a-f]{32}$/.test(answerId)) throw new ReceiptError(400, 'code_malformed');
  const now = (deps.now ?? Date.now)();
  const receipt = await readPublished(db, receiptId);
  const answer = await takeCode(db, receiptId, answerId, given.code, now);
  const reply = (statement: string, peId: string | null): ConfirmedAnswer => ({ answer_id: answerId, statement, sealed: answer.sealed, pe_id: peId });
  if (answer.status === 'confirmed' && answer.statement !== undefined) {
    return reply(answer.statement, receipt.approval?.answer_id === answerId ? receipt.approval.pe_id : null);
  }
  const signed: ReceiptAnswer = {
    iss: RECEIPT_ISS, answer_id: answerId, receipt_id: receiptId, digest: receipt.digest, answer: answer.answer,
    ...(answer.lines !== undefined ? { lines: answer.lines } : {}), email_commitment: answer.email_commitment,
    sealed_digest: receiptSealedDigestOf(answer.sealed), answered_at_ms: now,
  };
  const statement = signCompactJws(signed, receiptSigner(deps.env ?? process.env).key, RECEIPT_ANSWER_TYP);
  const answerRef = db.collection(WORK_RECEIPT_ANSWERS_COLLECTION).doc(answerId);
  const receiptRef = db.collection(WORK_RECEIPTS_COLLECTION).doc(receiptId);
  const { expire_at: _pendingExpiry, ...kept } = answer;
  const confirmed = { ...kept, status: 'confirmed', statement, answered_at_ms: now };
  const total = await db.collection(WORK_RECEIPT_ANSWERS_COLLECTION).where('receipt_id', '==', receiptId).where('status', '==', 'confirmed').get();
  if (total.docs.length >= RECEIPT_MAX_ANSWERS) throw new ReceiptError(409, 'receipt_has_too_many_answers');

  if (answer.answer !== 'questioned' && receipt.approval === undefined && !answer.shares_owner
    // Asked again now: an account linked since the code was sent counts.
    && !await emailBelongsToOwner(db, receipt, answer, null)) {
    const burn = (await db.collection(PVT_BURN_RECORDS_COLLECTION).doc(receipt.burn_id).get()).data();
    // Minutes after publishing at most. Until the burn is final, the receipt itself could still be withdrawn.
    if (burn?.finality === 'provisional') throw new ReceiptError(503, 'burn_not_final_yet');
    try {
      const sealed = await generatePE(deps, {
        walletId: receipt.wallet_id,
        agentId: receipt.actor_id,
        actorAddress: receipt.issuer_address,
        ownerType: receipt.issuer_kind === 'agent' ? 'agent' : 'human',
        actionType: 'client_approval',
        witnessClass: 'relay_verified',
        metadata: { receipt_id: receiptId, receipt_digest: receipt.digest, answer_id: answerId, answer: answer.answer },
        observedCanonicalEventId: `receipt_approval:${receiptId}`,
        artifactHash: sha256(`receipt_approval:${receiptId}`),
        durableViaOrdinaryIntake: true,
        timestampOverride: now,
        atomicEntityPrecondition: async (txn) => {
          const [r, a] = await Promise.all([txn.get(receiptRef), txn.get(answerRef)]);
          const current = r.data() as unknown as ReceiptRow | undefined;
          if (current === undefined || current.digest !== receipt.digest) throw new ReceiptError(404, 'receipt_not_found');
          if (current.approval !== undefined) throw new AnotherApprovalFirst();
          if ((a.data() as unknown as ReceiptAnswerRow | undefined)?.status !== 'pending') throw new AnotherApprovalFirst();
        },
        atomicEntityWrite: (txn, peId) => {
          txn.set(answerRef, confirmed);
          txn.update(receiptRef, { approval: { answer_id: answerId, pe_id: peId } });
        },
      });
      return reply(statement, sealed.peId);
    } catch (error) {
      if (!(error instanceof AnotherApprovalFirst)) throw error;
    }
  }
  // Recorded without an act: a question, a later approval, or the owner's own address.
  return db.runTransaction(async (txn): Promise<ConfirmedAnswer> => {
    const [r, a] = await Promise.all([txn.get(receiptRef), txn.get(answerRef)]);
    const current = a.data() as unknown as ReceiptAnswerRow | undefined;
    if (!r.exists || current === undefined) throw new ReceiptError(404, 'receipt_not_found');
    if (current.status === 'confirmed' && current.statement !== undefined) {
      const approval = (r.data() as unknown as ReceiptRow).approval;
      return reply(current.statement, approval?.answer_id === answerId ? approval.pe_id : null);
    }
    txn.set(answerRef, confirmed);
    return reply(statement, null);
  });
}
