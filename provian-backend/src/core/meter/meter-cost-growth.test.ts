import { kendallS, kendallThreshold, opGrowth, seriesGrows, type OpCounts } from './meter-cost-growth';

// Daily reads master's 42-day meter-cost run recorded (2026-12-02) for every count that varied
// from day to day. The phone's mailbox reads come from the ack transactions retrying under
// contention: a fixed floor with bounded retries on top and no trend.
const MASTER_NOISY: Record<string, number[]> = {
  'phone_mailbox:pe_mailbox_v1': [238, 260, 254, 242, 263, 262, 247, 282, 241, 240, 305, 241, 292, 245, 242, 240, 241, 241, 254, 254, 238, 251, 243, 241, 237, 256, 262, 255, 242, 244, 240, 238, 242, 240, 265, 244, 258, 254, 275, 247, 254, 269],
  'phone_mailbox:meter_batches_v1': [48, 59, 56, 50, 60, 60, 52, 71, 49, 49, 81, 49, 76, 51, 50, 49, 49, 49, 56, 56, 48, 54, 50, 49, 47, 57, 60, 56, 50, 51, 49, 48, 50, 49, 61, 51, 58, 56, 67, 52, 56, 64],
  'phone_mailbox:private_retention_state_v1': [55, 66, 63, 57, 67, 67, 59, 78, 56, 56, 88, 56, 83, 58, 57, 56, 56, 56, 63, 63, 55, 61, 57, 56, 54, 64, 67, 63, 57, 58, 56, 55, 57, 56, 68, 58, 65, 63, 74, 59, 63, 71],
  // From day 4: before it the settlement's retained set is still filling.
  'settle_cycle:private_retention_state_v1': [122, 121, 122, 122, 122, 122, 121, 122, 120, 122, 122, 120, 121, 122, 120, 122, 122, 121, 122, 121, 122, 121, 122, 122, 122, 122, 121, 122, 121, 122, 121, 122, 121, 121, 122, 121, 122, 122],
  'settle_cycle:pvt9_settlement_cycles_v1': [15, 12, 14, 14, 14, 13, 14, 14, 14, 14, 13, 14, 12, 14, 14, 12, 13, 14, 12, 14, 14, 13, 14, 13, 14, 13, 14, 14, 14, 14, 13, 14, 13, 14, 13, 14, 13, 13, 14, 13, 14, 14],
};
/** The nightly's steady window: 9 days (DAYS-9..DAYS-1 with daily settlement). */
const WINDOW = 9;

function windowsOf(series: readonly number[]): number[][] {
  return Array.from({ length: series.length - WINDOW + 1 }, (_, i) => series.slice(i, i + WINDOW));
}
const allWindows = Object.values(MASTER_NOISY).flatMap(windowsOf);
const trend = (w: readonly number[], perDay: number): number[] => w.map((v, i) => v + perDay * i);

describe('meter-cost growth check', () => {
  it('the trend threshold is the exact no-ties one at p <= 0.001', () => {
    // 9 days: 155 of 9! orderings have at most 3 inversions (p = 0.00043); 440 have at most 4 (p = 0.0012).
    expect(kendallThreshold(9)).toBe(30);
    expect(kendallThreshold(7)).toBe(21); // only the one fully ordered permutation, 1/5040
    expect(kendallThreshold(6)).toBeNull(); // 1/720 > 0.001: too short for a trend test
    expect(kendallS([1, 2, 3])).toBe(3);
    expect(kendallS([3, 3, 3])).toBe(0);
  });

  it('master: every window of every noisy count stays green', () => {
    expect(allWindows.length).toBeGreaterThan(150); // not an empty population
    expect(allWindows.filter(seriesGrows)).toEqual([]);
  });

  it('RED control: the last-day-above-the-rest rule goes red on master noise (the flake this replaces)', () => {
    const lastAbove = allWindows.filter((w) => w[w.length - 1] > Math.max(...w.slice(0, -1)));
    expect(lastAbove.length).toBeGreaterThan(10);
  });

  it('RED: every master window goes red once its count really grows', () => {
    // The noisiest count (the phone's mailbox page reads) trending +26 reads a day and every other
    // noisy count +14 a day: red on every recorded window.
    for (const [name, series] of Object.entries(MASTER_NOISY)) {
      const perDay = name === 'phone_mailbox:pe_mailbox_v1' ? 26 : 14;
      for (const w of windowsOf(series)) expect(seriesGrows(trend(w, perDay))).toBe(true);
    }
  });

  it('RED: a deterministic count goes red on any rise, even one read on the last day', () => {
    expect(seriesGrows([324, 324, 324, 324, 324, 324, 324, 324, 324])).toBe(false);
    expect(seriesGrows([324, 324, 324, 324, 324, 324, 324, 324, 325])).toBe(true);
    expect(seriesGrows(trend(new Array<number>(WINDOW).fill(24), 1))).toBe(true);
    // A window too short for the trend test keeps the strict rule.
    expect(seriesGrows([12, 14, 13])).toBe(false);
    expect(seriesGrows([12, 14, 15])).toBe(true);
  });

  it('opGrowth reads each phase, collection and field of the window, including a count new on the last day', () => {
    const day = (mailboxReads: number, extra?: number): Record<string, OpCounts> => ({
      phone_mailbox: { pe_mailbox_v1: { reads: mailboxReads, writes: 1 }, ...(extra !== undefined ? { meter_batches_v1: { reads: extra } } : {}) },
      ingest: { meter_batches_v1: { reads: 324, writes: 24 } },
    });
    const noisy = MASTER_NOISY['phone_mailbox:pe_mailbox_v1'].slice(33);
    const byDay = noisy.map((r) => day(r));
    const window = noisy.map((_, i) => i);
    expect(opGrowth(byDay, ['ingest', 'phone_mailbox'], window)).toEqual([]);
    const grown = [...byDay.slice(0, -1), day(noisy[noisy.length - 1], 5)];
    expect(opGrowth(grown, ['ingest', 'phone_mailbox'], window)).toEqual(['phone_mailbox:meter_batches_v1:reads 0->5']);
    const trending = noisy.map((r, i) => day(r + 30 * i));
    expect(opGrowth(trending, ['ingest', 'phone_mailbox'], window)).toEqual([expect.stringMatching(/^phone_mailbox:pe_mailbox_v1:reads /)]);
  });
});
