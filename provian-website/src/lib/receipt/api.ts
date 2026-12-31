/** The relay's receipt routes (docs/WORK_RECEIPTS.md), as the page uses them. No request carries the link's key. */
import { sealAnswer } from './private';
import { receiptShapeError, type Receipt, type ReceiptAnswerEntry, type ReceiptAnswerKind, type ReceiptPrivate } from './receipt-wire';

const API = 'https://api.provian.ai/v1/receipts';

/** `reason` is the relay's own word, `unreachable` when no answer came back, or `wrong_receipt`. */
export class ReceiptApiError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

async function call(path: string, timeoutMs: number, body?: unknown): Promise<unknown> {
  let response: Response;
  let reply: unknown;
  try {
    response = await fetch(`${API}/${path}`, {
      ...(body !== undefined ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(timeoutMs),
    });
    reply = await response.json();
  } catch {
    throw new ReceiptApiError('unreachable');
  }
  if (!response.ok) {
    const reason = (reply as { error?: unknown } | null)?.error;
    throw new ReceiptApiError(typeof reason === 'string' ? reason : 'unreachable');
  }
  return reply;
}

export async function readReceipt(id: string): Promise<{ receipt: Receipt; answers: readonly ReceiptAnswerEntry[] }> {
  const reply = await call(id, 30_000) as { receipt?: unknown; answers?: unknown } | null;
  // Nothing is shown from a reply that isn't the receipt the link names.
  if (receiptShapeError(reply?.receipt) !== null || (reply?.receipt as Receipt).receipt_id !== id || !Array.isArray(reply?.answers)) {
    throw new ReceiptApiError('wrong_receipt');
  }
  return { receipt: reply?.receipt as Receipt, answers: reply?.answers as ReceiptAnswerEntry[] };
}

export const readEvidence = (id: string): Promise<unknown> => call(`${id}/evidence`, 120_000);

export interface AnswerDraft {
  readonly answer: ReceiptAnswerKind;
  readonly lines: readonly number[];
  readonly email: string;
  readonly text: string;
}
export interface AnswerRequest {
  readonly email: string;
  readonly email_salt: string;
  readonly answer: ReceiptAnswerKind;
  readonly lines?: readonly number[];
  readonly sealed: ReceiptPrivate;
  readonly language: string;
}

/** The relay knows a repeated request by its salt and ciphertext, so build one per answer and send that one again to retry. */
export async function answerRequestOf(key: CryptoKey, receiptId: string, draft: AnswerDraft, language: string): Promise<AnswerRequest> {
  const email = draft.email.trim().toLowerCase();
  return {
    email, ...await sealAnswer(key, receiptId, email, draft.text.trim()), answer: draft.answer,
    // Only a question may name lines, and an empty list is refused.
    ...(draft.answer === 'questioned' && draft.lines.length > 0 ? { lines: [...draft.lines].sort((a, b) => a - b) } : {}),
    language: language.slice(0, 2).toLowerCase(),
  };
}

/** Ask for a code. Returns the pending answer's id and when its code stops working. */
export async function startAnswer(id: string, request: AnswerRequest): Promise<{ answerId: string; expiresAt: number }> {
  const reply = await call(`${id}/answers`, 30_000, request) as { answer_id?: unknown; expires_at_ms?: unknown } | null;
  if (typeof reply?.answer_id !== 'string' || !/^ans_[0-9a-f]{32}$/.test(reply.answer_id) || typeof reply.expires_at_ms !== 'number') {
    throw new ReceiptApiError('unreachable');
  }
  return { answerId: reply.answer_id, expiresAt: reply.expires_at_ms };
}

export async function confirmAnswer(id: string, answerId: string, code: string): Promise<ReceiptAnswerEntry> {
  const reply = await call(`${id}/answers/${answerId}/confirm`, 60_000, { code }) as Partial<ReceiptAnswerEntry> | null;
  if (typeof reply?.statement !== 'string' || reply.sealed === undefined) throw new ReceiptApiError('unreachable');
  return { statement: reply.statement, sealed: reply.sealed };
}
