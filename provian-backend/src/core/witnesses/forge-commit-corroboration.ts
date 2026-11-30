/**
 * The GitLab / Bitbucket cross-witness corroboration signal, emitted whenever a
 * delivered commit is CONFIRMED by its provider — at intake, or later.
 *
 * A confirmed forge commit is an independent witness of that commit, so its
 * `{gitlab|bitbucket}_webhook_attestation` signal goes to the PEs that carry the
 * same commit for the owner the delivery attributes it to (Security Invariant
 * #8: a valid signal is never suppressed). An UNCONFIRMED commit is unverifiable
 * evidence and sends nothing until it is confirmed; its confirmation record keeps
 * what is needed to send it then:
 * - a held PE's record: the pending-evidence resolver confirms the commit,
 *   records the signal as due (`markForgeSignalPending`) before it applies the
 *   row's outcome, and sends it after (`emitConfirmedForgeCorroborations`);
 * - a corroboration-only record (the delivery recorded no PE, e.g. no mapped
 *   author): `sweepForgeCorroborationRecords` confirms and sends it.
 * The sweep also sends every signal recorded as due and not yet sent, so a
 * crash between a confirmation and its signal never drops it. A refuted commit
 * (the provider says it is not in the repository) sends nothing.
 *
 * EVERY PENDING RECORD IS REACHED. A corroboration-only record the provider
 * cannot answer yet (a private repository without a read token, an outage)
 * stays pending, so the sweep never reads them in a fixed order: each record
 * carries when it is next due (`corroboration_check_due_at_ms`), a pass reads
 * one bounded page of the records due now, oldest-due first, and every answer
 * that is not final moves that record's next check later (doubling from one
 * hour, at most a week apart). A page of records that keep answering
 * `access_required` therefore cannot hide the records behind it: they leave the
 * front of the queue, and each pass reaches further. No record is ever dropped.
 */

import type { Firestore } from 'firebase-admin/firestore';
import type { AgentBankDeps } from '../agent-bank/types';
import { emitBackendCorroboration } from '../corroboration/CorroborationManager';
import { findPEsByCommitSha } from './pe-lookup';
import {
  FORGE_COMMIT_CONFIRMATIONS_COLLECTION,
  confirmHeldForgeCommit,
  corroborationOnlyRecordId,
  isConfirmationRecord,
  type ForgeCommitConfirmationRecord,
  type ForgeConfirmation,
} from './forge-commit-confirmation';

/** The first re-check of a corroboration-only record the provider could not answer: one sweep cadence. */
export const FORGE_CORROBORATION_RECHECK_BASE_MS = 60 * 60 * 1000;
/** The longest wait between two checks of one record; it is never given up on. */
export const FORGE_CORROBORATION_RECHECK_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/** When a record that has had `attempts` unanswered checks is next due. */
export function nextCorroborationCheckAtMs(nowMs: number, attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 20);
  return nowMs + Math.min(FORGE_CORROBORATION_RECHECK_BASE_MS * 2 ** exponent, FORGE_CORROBORATION_RECHECK_MAX_MS);
}

function recordId(record: ForgeCommitConfirmationRecord): string {
  return record.pe_id ?? corroborationOnlyRecordId(
    record.provider, record.installation_id, record.commit_sha, record.corroboration_owner_id,
  );
}

/** Record that a confirmed commit's signal is due, before anything else happens to its delivery. */
export async function markForgeSignalPending(
  db: Firestore,
  record: ForgeCommitConfirmationRecord,
): Promise<void> {
  if (record.corroboration_state !== 'pending') return;
  await db.collection(FORGE_COMMIT_CONFIRMATIONS_COLLECTION).doc(recordId(record))
    .update({ sweep_state: 'signal_pending', corroboration_check_due_at_ms: null });
}

/**
 * Send the confirmed commit's signal to every PE carrying the commit for the
 * owner the delivery attributed it to (never the delivery's own PE), then mark
 * the record emitted. Returns how many signals were sent.
 */
export async function emitConfirmedForgeCorroborations(
  deps: AgentBankDeps,
  record: ForgeCommitConfirmationRecord,
): Promise<number> {
  // Sent once: a record already marked emitted (or refuted) sends nothing again.
  if (record.corroboration_state !== 'pending') {
    if (record.sweep_state !== null) {
      await deps.db.collection(FORGE_COMMIT_CONFIRMATIONS_COLLECTION).doc(recordId(record))
        .update({ sweep_state: null });
    }
    return 0;
  }
  const matches = await findPEsByCommitSha(deps.db, record.commit_sha, record.provider);
  let sent = 0;
  for (const match of matches) {
    if (match.envelopeId === record.pe_id) continue;
    if (!match.hash) continue;
    if (match.userId !== record.corroboration_owner_id) continue;
    await emitBackendCorroboration(deps, {
      targetPeId: match.envelopeId,
      targetPeHash: match.hash,
      signalType: `${record.provider}_webhook_attestation`,
      corroboratingParty: `${record.provider}_app`,
      evidence: `delivery=${record.delivery_id},commit=${record.commit_sha}`,
      evidenceRef: record.delivery_id,
      walletId: match.userId,
      agentId: match.agentId,
      actorAddress: '',
    });
    sent += 1;
  }
  await markCorroboration(deps.db, record, 'emitted');
  return sent;
}

export async function markCorroboration(
  db: Firestore,
  record: ForgeCommitConfirmationRecord,
  state: 'emitted' | 'refuted',
): Promise<void> {
  await db.collection(FORGE_COMMIT_CONFIRMATIONS_COLLECTION).doc(recordId(record))
    .update({ corroboration_state: state, sweep_state: null, corroboration_check_due_at_ms: null });
}

export interface ForgeCorroborationSweepResult {
  readonly scanned: number;
  readonly emitted: number;
  readonly refuted: number;
  readonly still_pending: number;
  /** Records that cannot be read as a confirmation record: taken off the schedule, never sent. */
  readonly unreadable: number;
}

/**
 * One pass: send every signal recorded as due (each leaves the queue when sent);
 * then read one page of the corroboration-only records due now, oldest-due
 * first: ask the provider, send on a confirmation, close on a refutation, and
 * move every other record's next check later.
 */
export async function sweepForgeCorroborationRecords(
  deps: AgentBankDeps,
  options: {
    readonly nowMs?: number;
    readonly limit?: number;
    readonly confirm?: (record: ForgeCommitConfirmationRecord) => Promise<ForgeConfirmation>;
  } = {},
): Promise<ForgeCorroborationSweepResult> {
  const collection = deps.db.collection(FORGE_COMMIT_CONFIRMATIONS_COLLECTION);
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.limit ?? 50;
  const confirm = options.confirm ?? ((record) => confirmHeldForgeCommit(deps.db, record));
  const result = { scanned: 0, emitted: 0, refuted: 0, still_pending: 0, unreadable: 0 };
  const unschedule = (id: string) => collection.doc(id)
    .update({ sweep_state: null, corroboration_check_due_at_ms: null });

  const due = await collection.where('sweep_state', '==', 'signal_pending').limit(limit).get();
  for (const doc of due.docs) {
    result.scanned += 1;
    const data: Record<string, unknown> = doc.data();
    const record: unknown = data;
    const peId = typeof data.pe_id === 'string' ? data.pe_id : null;
    if (!isConfirmationRecord(record, peId)) {
      // Not a record the relay wrote: it can carry no valid signal, and it must not hold the queue.
      await unschedule(doc.id);
      result.unreadable += 1;
      continue;
    }
    await emitConfirmedForgeCorroborations(deps, record);
    result.emitted += 1;
  }

  const unconfirmed = await collection.where('corroboration_check_due_at_ms', '<=', nowMs)
    .orderBy('corroboration_check_due_at_ms', 'asc')
    .limit(limit)
    .get();
  for (const doc of unconfirmed.docs) {
    result.scanned += 1;
    const record: unknown = doc.data();
    if (!isConfirmationRecord(record, null)
      || record.corroboration_state !== 'pending'
      || record.sweep_state !== 'corroboration_only_pending') {
      await unschedule(doc.id);
      result.unreadable += 1;
      continue;
    }
    let answer: ForgeConfirmation | null;
    try {
      answer = await confirm(record);
    } catch {
      answer = null;
    }
    if (answer !== null && answer.status === 'confirmed') {
      await markForgeSignalPending(deps.db, record);
      await emitConfirmedForgeCorroborations(deps, record);
      result.emitted += 1;
    } else if (answer !== null && answer.status === 'not_found') {
      await markCorroboration(deps.db, record, 'refuted');
      result.refuted += 1;
    } else {
      // Not final: later, with backoff, so the records behind this one are reached.
      const attempts = (typeof record.corroboration_check_attempts === 'number' ? record.corroboration_check_attempts : 0) + 1;
      await collection.doc(doc.id).update({
        corroboration_check_attempts: attempts,
        corroboration_check_due_at_ms: nextCorroborationCheckAtMs(nowMs, attempts),
      });
      result.still_pending += 1;
    }
  }
  return result;
}
