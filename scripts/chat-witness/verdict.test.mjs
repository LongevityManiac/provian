import { describe, expect, it, vi } from 'vitest';
import { uninterrupted, verdictOf, preferCheck } from './verdict';

const missed = (markerVerdicts, limited = null) => verdictOf(
  { records: 0, markerVerdicts }, { replies: [0], expectSecondTurn: false, limited },
);

describe('voice and typed check evidence', () => {
  it('distinguishes an unanswered question from a measured marker miss', () => {
    for (const samples of [[], [{ matched: false, counts: [] }], [{ matched: true, counts: [2, 0] }]]) {
      expect(missed(samples).verdict).toBe('inconclusive');
    }
    expect(missed([{ matched: false, counts: [0, 0] }])).toMatchObject({ verdict: 'unmatched', records: 0 });
    expect(missed([], 'usage limit').verdict).toBe('unreachable');
  });

  it('does not clear a measured failure with a blocked retry', () => {
    const failure = missed([{ matched: false, counts: [0, 0] }]);
    const ok = { verdict: 'ok', records: 1 };
    expect(preferCheck(failure, missed([]))).toEqual(failure);
    expect(preferCheck(failure, { verdict: 'unreachable', records: 0 })).toEqual(failure);
    expect(preferCheck(failure, ok)).toEqual(ok);
    expect(preferCheck(missed([]), failure)).toEqual(failure);
    expect(preferCheck(missed([]), ok)).toEqual(ok);
  });

  it('rejects a slept attempt even when no timer callback ran before completion', async () => {
    vi.useFakeTimers();
    try {
      const ok = { verdict: 'ok', records: 1 };
      expect(await uninterrupted(async () => {
        await vi.advanceTimersByTimeAsync(43000);
        return ok;
      })).toEqual(ok);
      for (const result of [ok, missed([{ matched: false, counts: [0, 0] }])]) {
        const check = await uninterrupted(async () => {
          vi.setSystemTime(Date.now() + 199000);
          return result;
        });
        expect(check.verdict).toBe('inconclusive');
        expect(check.detail).toContain('199');
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
