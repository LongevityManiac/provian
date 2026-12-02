/**
 * The meter-cost simulation's growth check: does any daily op count grow with history?
 *
 * Each count is compared across the simulation's steady window (the days after the TTL sweep has
 * reached its steady state), at the same point of the settlement period.
 *
 * - Every count is growth when its last day is above every earlier day of the window, except the
 *   counts master shows to be noisy.
 * - The noisy counts are the phone's mailbox reads: the acknowledgement's page transactions retry
 *   under contention, so those reads sit on a fixed floor with a bounded number of retries on top
 *   (over 42 simulated days on master, never more than 72% above the floor), and the last day is
 *   above the previous eight about one run in nine with no trend at all. A noisy count is growth
 *   when the window shows a monotonic trend, or when its last day is more than twice the window's
 *   floor. The trend test: Kendall's S over the window (later-higher day pairs minus later-lower
 *   ones) reaches the value an untrended series reaches with probability at most
 *   `NOISY_TREND_ALPHA`; ties only lower S, so the exact no-ties threshold is conservative. A
 *   window too short for that probability keeps the last-day rule.
 */

export type OpCounts = Record<string, Partial<Record<'reads' | 'writes' | 'deletes', number>>>;

/** The chance an untrended noisy count is called growth, per count per run. */
export const NOISY_TREND_ALPHA = 0.001;

const FIELDS = ['reads', 'writes', 'deletes'] as const;

/** Number of permutations of n distinct values by inversion count (the Mahonian numbers). */
function inversionCounts(n: number): number[] {
  let dist = [1];
  for (let k = 2; k <= n; k += 1) {
    const next = new Array<number>(dist.length + k - 1).fill(0);
    for (let i = 0; i < dist.length; i += 1) for (let j = 0; j < k; j += 1) next[i + j] += dist[i];
    dist = next;
  }
  return dist;
}

/**
 * The smallest S an untrended series of n distinct values reaches with probability at most
 * `alpha`, or null when no S does (the window is too short).
 */
export function kendallThreshold(n: number, alpha: number = NOISY_TREND_ALPHA): number | null {
  if (n < 2) return null;
  const counts = inversionCounts(n);
  const total = counts.reduce((a, b) => a + b, 0);
  const pairs = (n * (n - 1)) / 2;
  // S = pairs - 2 * inversions; P(S >= s) = P(inversions <= (pairs - s) / 2).
  let cumulative = 0;
  let best: number | null = null;
  for (let inv = 0; inv < counts.length; inv += 1) {
    cumulative += counts[inv];
    if (cumulative / total > alpha) break;
    best = pairs - 2 * inv;
  }
  return best;
}

export function kendallS(values: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < values.length; i += 1) {
    for (let j = i + 1; j < values.length; j += 1) s += Math.sign(values[j] - values[i]);
  }
  return s;
}

/** The counts master shows to be noisy: reads while the phone files its mailbox (ack retries). */
export function isNoisyCount(phase: string, field: 'reads' | 'writes' | 'deletes'): boolean {
  return phase === 'phone_mailbox' && field === 'reads';
}

/** How far above the window's floor a noisy count's last day may go before it is growth. */
export const NOISY_FLOOR_MULTIPLE = 2;

/** Is this window of one count (oldest first, the last day last) growth with history? */
export function seriesGrows(values: readonly number[], noisy: boolean): boolean {
  if (values.length < 2) return false;
  const earlier = values.slice(0, -1);
  const last = values[values.length - 1];
  const max = Math.max(...earlier);
  const threshold = kendallThreshold(values.length);
  if (!noisy || threshold === null) return last > max;
  return kendallS(values) >= threshold || last > NOISY_FLOOR_MULTIPLE * Math.min(...earlier);
}

/**
 * Every count of every phase that grows over the window, as `phase:collection:field a->b`
 * (the window's earlier maximum and its last day). `byDay` is indexed by simulated day.
 */
export function opGrowth(
  byDay: readonly Record<string, OpCounts>[],
  phases: readonly string[],
  window: readonly number[],
): string[] {
  const growth: string[] = [];
  if (window.length < 2) return growth;
  for (const p of phases) {
    const days = window.map((d) => byDay[d][p] ?? {});
    for (const coll of new Set(days.flatMap((a) => Object.keys(a)))) {
      for (const f of FIELDS) {
        const values = days.map((a) => a[coll]?.[f] ?? 0);
        if (seriesGrows(values, isNoisyCount(p, f))) {
          growth.push(`${p}:${coll}:${f} ${Math.max(...values.slice(0, -1))}->${values[values.length - 1]}`);
        }
      }
    }
  }
  return growth;
}
