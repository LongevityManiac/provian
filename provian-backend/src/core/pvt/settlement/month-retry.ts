import { randomUUID } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { SettlementMonthPending } from '../../recourse/calendar-month';
import type { SettlementDb } from './durable-settlement-store';
import {
  OperatorRefusal, runSettlement, settlementRunNeedsAlarm, summarizeSettlementRun,
  SETTLEMENT_CYCLE_MAX_RUN_MS, SETTLEMENT_CYCLE_LEASE_MARGIN_MS, type SettlementLaneScope,
} from './operator-runtime';

// One server-only wakeup per scheduled scope. No payee, fee, amount, nonce, ticket,
// calldata or authority is stored here. Every attempt enters the normal armed runner.
const COLLECTION = 'pvt_settlement_month_wait_v1';
const lanes = ['genesis', 'standard', 'both'] as const;

function check(row: FirebaseFirestore.DocumentData, lane: SettlementLaneScope): void {
  if (row.lane !== lane || !Number.isSafeInteger(row.since) || row.since <= 0
    || !Number.isSafeInteger(row.until) || row.until < 0
    || (row.until === 0 ? row.worker !== null : typeof row.worker !== 'string' || !row.worker)) {
    throw new Error('invalid_settlement_month_wait');
  }
}

export async function deferScheduledMonth(db: Firestore, lane: SettlementLaneScope): Promise<void> {
  const ref = db.collection(COLLECTION).doc(lane);
  await db.runTransaction(async tx => {
    const existing = (await tx.get(ref)).data();
    if (existing) return check(existing, lane);
    tx.create(ref, { lane, since: Date.now(), until: 0, worker: null });
  });
}

/** Called only by the scheduler-authenticated sweep. Never sleep under a signer lease.
 * A process loss leaves the wakeup recoverable. Claim and nonce safety still belongs
 * to the signer lease, batch reconciliation, ledger and kernel. */
export async function retryScheduledMonths(db: Firestore): Promise<void> {
  let failed = false;
  for (const lane of lanes) {
    try {
      await retryLane(db, lane);
    } catch (error) {
      failed = true;
      console.error('[pvt9-settlement-run] month retry failed', lane, error instanceof Error ? error.message : 'unknown');
    }
  }
  if (failed) throw new Error('settlement_month_retry_failed');
}

async function retryLane(db: Firestore, lane: SettlementLaneScope): Promise<void> {
  const ref = db.collection(COLLECTION).doc(lane);
  const candidate = (await ref.get()).data();
  if (!candidate) return;
  check(candidate, lane);
  if (candidate.until > Date.now()) return;
  const worker = randomUUID();
  const acquired = await db.runTransaction(async tx => {
    const row = (await tx.get(ref)).data();
    if (!row) return false;
    check(row, lane);
    const now = Date.now();
    if (row.until > now) return false;
    tx.update(ref, { worker, until: now + SETTLEMENT_CYCLE_MAX_RUN_MS + SETTLEMENT_CYCLE_LEASE_MARGIN_MS });
    return true;
  });
  if (!acquired) return;

  // Once the runner gives a definitive result the month wait is over. A
  // different alarm must not repeatedly open new cycles against the daily limit.
  let wait = false;
  try {
    const result = await runSettlement({ db: db as unknown as SettlementDb, dryRun: false, lane, log: console.log });
    const summary = summarizeSettlementRun(result);
    if (settlementRunNeedsAlarm(result)) {
      console.error('[pvt9-settlement-run] SCHEDULED ALARM after month wait', summary);
      if (result.settlement?.stopReason === 'cursor_evidence_unavailable') {
        wait = true;
        return;
      }
      throw new Error('scheduled_month_retry_stopped');
    }
    if (result.dryRun || !result.settlement || result.settlement.outcome !== 'completed' || result.lane !== lane) {
      throw new Error('scheduled_month_retry_incomplete');
    }
    console.log('[pvt9-settlement-run] month wait complete', summary);
  } catch (error) {
    if (!(error instanceof SettlementMonthPending)
      && !(error instanceof OperatorRefusal && error.reason === 'settlement_run_in_progress')) throw error;
    wait = true;
    console.log('[pvt9-settlement-run] waiting', lane, error.message);
  } finally {
    await db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      if (current?.worker !== worker) return;
      if (!wait) tx.delete(ref);
      else tx.update(ref, { worker: null, until: 0 });
    });
  }
}
