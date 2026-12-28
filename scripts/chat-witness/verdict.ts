import type { SessionLog } from './session';

export type Verdict = 'ok' | 'no_record' | 'extra_records' | 'unmatched' | 'inconclusive' | 'signed_out' | 'unreachable' | 'harness_error';
export interface Check { verdict: Verdict; records: number; detail?: string }

export function verdictOf(log: SessionLog, opts: { replies: number[]; expectSecondTurn: boolean; limited: string | null }): Check {
  // A typed chat is counted from the keyboard even when the markers see nothing, so a record alone
  // proves nothing about the markers. The markers must see every reply as a new turn: that is all a
  // voice chat has to be counted by.
  if (log.records > 1) return { verdict: 'extra_records', records: log.records };
  // A reply missing because the provider is refusing the account for now: say so, not that the
  // markers broke.
  if (opts.limited && opts.replies.some(n => n === 0)) return { verdict: 'unreachable', records: log.records, detail: `the provider is not answering: "${opts.limited}"` };
  // The watcher reports one count per candidate on a conversation page. No sample at
  // all can mean that the provider never answered, especially with a fake microphone.
  const measured = log.markerVerdicts.filter(v => v.counts.length > 0);
  if (measured.length && measured.every(v => !v.matched && v.counts.every(n => n === 0))) {
    return { verdict: 'unmatched', records: log.records, detail: `no markers matched on the conversation page (counts ${JSON.stringify(measured.at(-1)?.counts)})` };
  }
  if (!opts.replies[0]) return { verdict: 'inconclusive', records: log.records, detail: measured.length
    ? 'markers were present but no first turn was observed' : 'no first turn or marker measurement was observed' };
  if (opts.expectSecondTurn && !opts.replies[1]) return { verdict: 'inconclusive', records: log.records, detail: 'no second turn was observed after sending the second question' };
  if (log.records === 1) return { verdict: 'ok', records: 1 };
  return { verdict: 'no_record', records: 0, detail: `turns ${log.turnsAdded}, keyboard ${log.keyboardInputs}` };
}

/** A blocked retry cannot contradict a measurement. A clean retry still supersedes it. */
export function preferCheck(first: Check, retry: Check): Check {
  const measured = (c: Check) => ['unmatched', 'no_record', 'extra_records'].includes(c.verdict);
  return measured(first) && !measured(retry) && retry.verdict !== 'ok' ? first : retry;
}

/** A page timeout and a machine that slept through the test are different observations.
 * Sample across the long voice wait and once on return, before any queued timer can run. */
export async function uninterrupted(check: () => Promise<Check>): Promise<Check> {
  let last = Date.now(), gap = 0;
  const sample = () => {
    const now = Date.now();
    gap = Math.max(gap, Math.abs(now - last));
    last = now;
  };
  const timer = setInterval(sample, 1000);
  try {
    const result = await check();
    sample();
    return gap < 5000 ? result : {
      verdict: 'inconclusive', records: result.records,
      detail: `check interrupted for ${Math.round(gap / 1000)}s (sleep, clock change or process stall)`,
    };
  } finally {
    clearInterval(timer);
  }
}
