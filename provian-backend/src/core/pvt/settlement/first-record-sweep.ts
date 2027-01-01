import type { Firestore } from 'firebase-admin/firestore';
import { waitingFirstRecords } from '../../meter/first-record-claims';
import { SettlementMonthPending } from '../../recourse/calendar-month';
import type { SettlementDb } from './durable-settlement-store';
import { OperatorRefusal, runSettlement, scheduledIssuancePayeeHold, settlementRunNeedsAlarm, summarizeSettlementRun } from './operator-runtime';

/** The pending member itself is the wakeup. No dequeue, fee service, or
 * month-wait ticket is needed. Look before resolving a target or signer. */
export async function sweepFirstRecords(db: Firestore): Promise<void> {
  const now = Date.now();
  const firstRecords = await waitingFirstRecords(db, now, scheduledIssuancePayeeHold(db));
  if (!firstRecords.payouts.size) return;
  if (now - firstRecords.oldestMs > 3_600_000) {
    console.error('[pvt9-settlement-run] SCHEDULED ALARM first record unpaid over one hour',
      { oldestMs: firstRecords.oldestMs, waiting: firstRecords.payouts.size });
  }
  try {
    const result = await runSettlement({
      db: db as unknown as SettlementDb, firstRecords, lane: 'standard', dryRun: false, log: console.log,
    });
    if (settlementRunNeedsAlarm(result)) {
      console.error('[pvt9-settlement-run] SCHEDULED ALARM first records', summarizeSettlementRun(result));
      throw new Error('first_record_settlement_stopped');
    }
  } catch (error) {
    if (error instanceof SettlementMonthPending
      || (error instanceof OperatorRefusal && error.reason === 'settlement_run_in_progress')) return;
    throw error;
  }
}
