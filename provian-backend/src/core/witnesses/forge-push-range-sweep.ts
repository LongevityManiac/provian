/**
 * The hourly sweep of held push ranges (forge-push-ranges.ts): each due range is
 * read further from its provider, and each commit it names is recorded exactly as
 * intake would have recorded it. A range is closed when read to its end (or when
 * the install that delivered it is gone or changed hands); otherwise it is asked
 * again with backoff. Runs beside the pending-evidence resolver.
 */
import type { AgentBankDeps } from '../agent-bank/types';
import {
  listDueForgePushRanges,
  settleForgePushRange,
  FORGE_PUSH_RANGES_COLLECTION,
  FORGE_PUSH_RANGE_MAX_AGE_MS,
  type ForgePushRangeRecord,
  type ForgePushRangeStep,
} from './forge-push-ranges';
import { expandHeldBitbucketRange } from './bitbucket-webhook';
import { expandHeldGitLabRange } from './gitlab-webhook';
import { expandHeldGitHubRange } from './github-webhook';

export interface ForgePushRangeSweepResult {
  scanned: number;
  done: number;
  progressed: number;
  retried: number;
  abandoned: number;
  unreadable: number;
  recorded: number;
}

export type ForgePushRangeExpander = (deps: AgentBankDeps, range: ForgePushRangeRecord) => Promise<ForgePushRangeStep>;

const EXPANDERS: Readonly<Record<ForgePushRangeRecord['provider'], ForgePushRangeExpander>> = {
  bitbucket: expandHeldBitbucketRange,
  gitlab: expandHeldGitLabRange,
  github: (deps, range) => expandHeldGitHubRange(deps, range),
};

export async function sweepForgePushRanges(
  deps: AgentBankDeps,
  options: {
    readonly nowMs?: number;
    readonly limit?: number;
    readonly expanders?: Partial<Record<ForgePushRangeRecord['provider'], ForgePushRangeExpander>>;
  } = {},
): Promise<ForgePushRangeSweepResult> {
  const nowMs = options.nowMs ?? Date.now();
  const result: ForgePushRangeSweepResult = { scanned: 0, done: 0, progressed: 0, retried: 0, abandoned: 0, unreadable: 0, recorded: 0 };
  for (const { id, record } of await listDueForgePushRanges(deps.db, nowMs, options.limit ?? 25)) {
    result.scanned += 1;
    if (record === null) {
      // Not a record the relay wrote: it names nothing to read, and must not hold the queue.
      await deps.db.collection(FORGE_PUSH_RANGES_COLLECTION).doc(id).update({ due_at_ms: null, fresh_due_at_ms: null });
      result.unreadable += 1;
      continue;
    }
    if (record.state !== 'pending') {
      await deps.db.collection(FORGE_PUSH_RANGES_COLLECTION).doc(id).update({ due_at_ms: null, fresh_due_at_ms: null });
      continue;
    }
    let step: ForgePushRangeStep;
    if (nowMs - record.created_at_ms > FORGE_PUSH_RANGE_MAX_AGE_MS) {
      // Never readable in its window (a private repository without read access, a forge
      // that keeps refusing): closed for good with the reason, so it holds no one up.
      step = { kind: 'abandon', reason: `range_expired:${record.last_reason ?? 'unknown'}` };
    } else {
      const expand = options.expanders?.[record.provider] ?? EXPANDERS[record.provider];
      try {
        step = await expand(deps, record);
      } catch (err) {
        step = { kind: 'retry', reason: err instanceof Error ? 'expand_failed' : 'expand_failed_unknown' };
      }
    }
    await settleForgePushRange(deps.db, id, record, step, nowMs);
    if (step.kind === 'done') { result.done += 1; result.recorded += step.recorded; }
    if (step.kind === 'progress') { result.progressed += 1; result.recorded += step.recorded; }
    if (step.kind === 'retry') result.retried += 1;
    if (step.kind === 'abandon') result.abandoned += 1;
  }
  return result;
}
