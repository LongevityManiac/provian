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
    .update({ sweep_state: 'signal_pending' });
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
    .update({ corroboration_state: state, sweep_state: null });
}

export interface ForgeCorroborationSweepResult {
  readonly scanned: number;
  readonly emitted: number;
  readonly refuted: number;
  readonly still_pending: number;
}

/**
 * One pass: send every signal recorded as due; then, for each corroboration-only
 * record, ask the provider, send on a confirmation, close on a refutation, and
 * leave the rest for the next pass.
 */
export async function sweepForgeCorroborationRecords(
  deps: AgentBankDeps,
  options: {
    readonly limit?: number;
    readonly confirm?: (record: ForgeCommitConfirmationRecord) => Promise<ForgeConfirmation>;
  } = {},
): Promise<ForgeCorroborationSweepResult> {
  const collection = deps.db.collection(FORGE_COMMIT_CONFIRMATIONS_COLLECTION);
  const limit = options.limit ?? 50;
  const confirm = options.confirm ?? ((record) => confirmHeldForgeCommit(deps.db, record));
  const result = { scanned: 0, emitted: 0, refuted: 0, still_pending: 0 };

  const due = await collection.where('sweep_state', '==', 'signal_pending').limit(limit).get();
  for (const doc of due.docs) {
    result.scanned += 1;
    const data: Record<string, unknown> = doc.data();
    const record: unknown = data;
    const peId = typeof data.pe_id === 'string' ? data.pe_id : null;
    if (!isConfirmationRecord(record, peId)) {
      result.still_pending += 1;
      continue;
    }
    await emitConfirmedForgeCorroborations(deps, record);
    result.emitted += 1;
  }

  const unconfirmed = await collection.where('sweep_state', '==', 'corroboration_only_pending').limit(limit).get();
  for (const doc of unconfirmed.docs) {
    result.scanned += 1;
    const record: unknown = doc.data();
    if (!isConfirmationRecord(record, null) || record.corroboration_state !== 'pending') {
      result.still_pending += 1;
      continue;
    }
    let answer: ForgeConfirmation;
    try {
      answer = await confirm(record);
    } catch {
      result.still_pending += 1;
      continue;
    }
    if (answer.status === 'confirmed') {
      await markForgeSignalPending(deps.db, record);
      await emitConfirmedForgeCorroborations(deps, record);
      result.emitted += 1;
    } else if (answer.status === 'not_found') {
      await markCorroboration(deps.db, record, 'refuted');
      result.refuted += 1;
    } else {
      result.still_pending += 1;
    }
  }
  return result;
}
