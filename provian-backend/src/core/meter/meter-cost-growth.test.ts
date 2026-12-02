import { isNoisyCount, kendallS, kendallThreshold, opGrowth, seriesGrows, type OpCounts } from './meter-cost-growth';

// Daily reads master's 42-day meter-cost run recorded (2026-12-02) for every count that varied
// from day to day. The phone's mailbox reads come from the ack transactions retrying under
// contention: a fixed floor with bounded retries on top and no trend.
const MASTER_NOISY: Record<string, number[]> = {
  'phone_mailbox:pe_mailbox_v1': [238, 260, 254, 242, 263, 262, 247, 282, 241, 240, 305, 241, 292, 245, 242, 240, 241, 241, 254, 254, 238, 251, 243, 241, 237, 256, 262, 255, 242, 244, 240, 238, 242, 240, 265, 244, 258, 254, 275, 247, 254, 269],
  'phone_mailbox:meter_batches_v1': [48, 59, 56, 50, 60, 60, 52, 71, 49, 49, 81, 49, 76, 51, 50, 49, 49, 49, 56, 56, 48, 54, 50, 49, 47, 57, 60, 56, 50, 51, 49, 48, 50, 49, 61, 51, 58, 56, 67, 52, 56, 64],
  'phone_mailbox:private_retention_state_v1': [55, 66, 63, 57, 67, 67, 59, 78, 56, 56, 88, 56, 83, 58, 57, 56, 56, 56, 63, 63, 55, 61, 57, 56, 54, 64, 67, 63, 57, 58, 56, 55, 57, 56, 68, 58, 65, 63, 74, 59, 63, 71],
};
// Counts that vary by one or two on master and never rose above their earlier window: they keep
// the last-day rule. From day 4 (before it the settlement's retained set is still filling).
const MASTER_QUIET: Record<string, number[]> = {
  'settle_cycle:private_retention_state_v1': [122, 121, 122, 122, 122, 122, 121, 122, 120, 122, 122, 120, 121, 122, 120, 122, 122, 121, 122, 121, 122, 121, 122, 122, 122, 122, 121, 122, 121, 122, 121, 122, 121, 121, 122, 121, 122, 122],
  'settle_cycle:pvt9_settlement_cycles_v1': [15, 12, 14, 14, 14, 13, 14, 14, 14, 14, 13, 14, 12, 14, 14, 12, 13, 14, 12, 14, 14, 13, 14, 13, 14, 13, 14, 14, 14, 14, 13, 14, 13, 14, 13, 14, 13, 13, 14, 13, 14, 14],
};
/** The nightly's steady window: 9 days (DAYS-9..DAYS-1 with daily settlement). */
const WINDOW = 9;

function windowsOf(series: readonly number[]): number[][] {
  return Array.from({ length: series.length - WINDOW + 1 }, (_, i) => series.slice(i, i + WINDOW));
}
const allWindows = Object.values(MASTER_NOISY).flatMap(windowsOf);
const quietWindows = Object.values(MASTER_QUIET).flatMap(windowsOf);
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

  it('master: every window of every count that varies stays green', () => {
    expect(allWindows.length).toBeGreaterThan(90); // not an empty population
    expect(allWindows.filter((w) => seriesGrows(w, true))).toEqual([]);
    expect(quietWindows.length).toBeGreaterThan(60);
    expect(quietWindows.filter((w) => seriesGrows(w, false))).toEqual([]);
    // Only the phone's mailbox reads are noisy.
    expect(isNoisyCount('phone_mailbox', 'reads')).toBe(true);
    expect(isNoisyCount('phone_mailbox', 'writes')).toBe(false);
    expect(isNoisyCount('settle_cycle', 'reads')).toBe(false);
  });

  it('RED control: the last-day-above-the-rest rule goes red on master noise (the flake this replaces)', () => {
    const lastAbove = allWindows.filter((w) => w[w.length - 1] > Math.max(...w.slice(0, -1)));
    expect(lastAbove.length).toBeGreaterThan(10);
    // ...which is exactly what a count outside the noisy set is still held to.
    for (const w of lastAbove) expect(seriesGrows(w, false)).toBe(true);
  });

  it('RED: every master window goes red once its count really grows', () => {
    // The noisiest count (the phone's mailbox page reads) trending +26 reads a day and every other
    // noisy count +14 a day: red on every recorded window.
    for (const [name, series] of Object.entries(MASTER_NOISY)) {
      const perDay = name === 'phone_mailbox:pe_mailbox_v1' ? 26 : 14;
      for (const w of windowsOf(series)) expect(seriesGrows(trend(w, perDay), true)).toBe(true);
    }
  });

  it('RED: a noisy count that rises late in the window goes red', () => {
    for (const w of windowsOf(MASTER_NOISY['phone_mailbox:pe_mailbox_v1'])) {
      const floor = Math.min(...w.slice(0, -1));
      // The last day alone past double the floor.
      expect(seriesGrows([...w.slice(0, -1), 2 * floor + 1], true)).toBe(true);
      // A rise over the last three days.
      expect(seriesGrows([...w.slice(0, -3), 1000, 1100, 1200], true)).toBe(true);
    }
    expect(seriesGrows([238, 260, 254, 242, 263, 262, 247, 282, 5000], true)).toBe(true);
  });

  it('RED: a count that repeats on a cycle or appears on some days keeps the last-day rule', () => {
    expect(seriesGrows([0, 50, 0, 0, 0, 0, 0, 0, 60], false)).toBe(true);
    expect(seriesGrows([12, 10, 13, 11, 14, 12, 15, 13, 16], false)).toBe(true);
    expect(seriesGrows([122, 121, 122, 122, 122, 122, 121, 122, 200], false)).toBe(true);
  });

  it('RED: a count outside the noisy set goes red on any rise, even one read on the last day', () => {
    expect(seriesGrows([324, 324, 324, 324, 324, 324, 324, 324, 324], false)).toBe(false);
    expect(seriesGrows([324, 324, 324, 324, 324, 324, 324, 324, 325], false)).toBe(true);
    expect(seriesGrows(trend(new Array<number>(WINDOW).fill(24), 1), false)).toBe(true);
    // A noisy count whose window is too short for the trend test keeps the last-day rule.
    expect(seriesGrows([12, 14, 13], true)).toBe(false);
    expect(seriesGrows([12, 14, 15], true)).toBe(true);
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

  it('opGrowth holds every count outside the mailbox reads to the last-day rule, and only the mailbox reads to the noisy rule', () => {
    // The same series in two places: one read more on the last day than on any earlier day, no
    // trend, far under twice the floor.
    const series = [240, 265, 244, 258, 254, 275, 247, 254, 276];
    const writes = [1, 1, 1, 1, 1, 1, 1, 1, 2];
    const byDay = series.map((v, i): Record<string, OpCounts> => ({
      phone_mailbox: { pe_mailbox_v1: { reads: v, writes: writes[i] } },
      ingest: { meter_batches_v1: { reads: v } },
      settle_cycle: { private_retention_state_v1: { reads: 122 } },
    }));
    const window = series.map((_, i) => i);
    // RED: outside the mailbox reads the rise is growth (the mailbox's own writes included); the
    // mailbox reads' rise is noise.
    expect(opGrowth(byDay, ['ingest', 'phone_mailbox', 'settle_cycle'], window).sort())
      .toEqual(['ingest:meter_batches_v1:reads 275->276', 'phone_mailbox:pe_mailbox_v1:writes 1->2']);
    // RED: a step on a quiet count, which a trend test would not call growth.
    byDay[byDay.length - 1].settle_cycle = { private_retention_state_v1: { reads: 200 } };
    expect(opGrowth(byDay, ['settle_cycle'], window)).toEqual(['settle_cycle:private_retention_state_v1:reads 122->200']);
  });

  it('deletes are counted, and the mailbox deletes keep the last-day rule', () => {
    expect(isNoisyCount('phone_mailbox', 'deletes')).toBe(false);
    const byDay = [0, 0, 0, 0, 0, 0, 0, 0, 5].map((d, i): Record<string, OpCounts> => ({
      anchor: { meter_batches_v1: { deletes: d } },
      phone_mailbox: { pe_mailbox_v1: { deletes: i === 8 ? 2 : 1 } },
    }));
    expect(opGrowth(byDay, ['anchor', 'phone_mailbox'], byDay.map((_, i) => i)).sort())
      .toEqual(['anchor:meter_batches_v1:deletes 0->5', 'phone_mailbox:pe_mailbox_v1:deletes 1->2']);
  });

  it('only the window\'s days are compared: earlier fill-up days and days outside the period are left out', () => {
    // 20 days: a fill-up that peaks at 500 on day 3, then 300 a day; days 11..19 are the window.
    const reads = Array.from({ length: 20 }, (_, d) => (d < 5 ? [100, 300, 400, 500, 450][d] : 300));
    reads[19] = 301;
    const byDay = reads.map((r): Record<string, OpCounts> => ({ ingest: { meter_batches_v1: { reads: r } } }));
    const window = Array.from({ length: 9 }, (_, i) => 11 + i);
    // RED: the window's own days show the rise the fill-up's peak would hide.
    expect(opGrowth(byDay, ['ingest'], window)).toEqual(['ingest:meter_batches_v1:reads 300->301']);
    // A settlement-day window skips the days between: a higher non-settlement day is not compared.
    const settle = reads.map((r, d): Record<string, OpCounts> => ({ settle_cycle: { pvt9_settlement_batches_v1: { reads: d % 7 === 5 ? 50 : 900 } } }));
    expect(opGrowth(settle, ['settle_cycle'], [5, 12, 19])).toEqual([]);
  });

  it('the thresholds hold at their edges', () => {
    // Kendall: S = 30 is growth on 9 days, S = 28 is not (both no-ties orderings).
    expect(kendallS([1, 2, 3, 4, 5, 6, 7, 9, 8])).toBe(34);
    const s30 = [2, 1, 3, 5, 4, 6, 8, 7, 9];
    const s28 = [2, 1, 3, 5, 4, 7, 6, 9, 8];
    expect(kendallS(s30)).toBe(30);
    expect(kendallS(s28)).toBe(28);
    // Keep the floor rule out of it: both stay far under twice their floor.
    const lift = (v: number[]) => v.map((x) => 1000 + x);
    expect(seriesGrows(lift(s30), true)).toBe(true);
    expect(seriesGrows(lift(s28), true)).toBe(false);
    // Floor: exactly twice the floor is not growth; one more is.
    const flat = [100, 140, 120, 130, 110, 125, 135, 115];
    expect(seriesGrows([...flat, 200], true)).toBe(false);
    expect(seriesGrows([...flat, 201], true)).toBe(true);
    // Last-day rule: the window's maximum on its first day counts.
    expect(seriesGrows([300, 100, 100, 100, 100, 100, 100, 100, 200], false)).toBe(false);
    expect(seriesGrows([300, 100, 100, 100, 100, 100, 100, 100, 301], false)).toBe(true);
  });

  it('opGrowth compares the whole window, its first day included', () => {
    const at = (x: number[], phase: string, coll: string) => x.map((v): Record<string, OpCounts> => ({ [phase]: { [coll]: { reads: v } } }));
    const nine = Array.from({ length: 9 }, (_, i) => i);
    // The window's maximum is its first day: the last day under it is not growth.
    expect(opGrowth(at([15, 13, 13, 13, 13, 13, 13, 13, 14], 'ingest', 'x'), ['ingest'], nine)).toEqual([]);
    // RED: the mailbox reads' floor is the window's first day: past twice it is growth.
    expect(opGrowth(at([100, 150, 150, 150, 150, 150, 150, 150, 250], 'phone_mailbox', 'pe_mailbox_v1'), ['phone_mailbox'], nine))
      .toEqual(['phone_mailbox:pe_mailbox_v1:reads 150->250']);
  });
});
