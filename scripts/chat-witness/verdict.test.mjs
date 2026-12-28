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

describe('ChatGPT typed setup on a temporary page', () => {
  const setup = () => ({
    records: 1, turnsAdded: 0, keyboardInputs: 1, chatgptPath: 'created',
    markerVerdicts: [{ provider: 'chatgpt', matched: true, candidate: 0, counts: [1, 0, 0] }],
  });

  it('only starts follow-ups on a newly created thread with exactly one measured turn', async () => {
    const { chatgptSetupReady } = await import('./verdict');
    const log = setup();
    expect(chatgptSetupReady(log)).toBe(true);
    for (const change of [{ chatgptPath: 'local' }, { chatgptPath: 'other' }, { markerVerdicts: [] },
      { turnsAdded: 1 }, { keyboardInputs: 0 }, { keyboardInputs: 2 }]) {
      expect(chatgptSetupReady({ ...log, ...change })).toBe(false);
    }
    for (const change of [{ matched: false }, { provider: 'claude' }, { counts: [0, 0, 0] }, { counts: [2, 0, 0] }]) {
      expect(chatgptSetupReady({ ...log, markerVerdicts: [{ ...log.markerVerdicts[0], ...change }] })).toBe(false);
    }
  });

  it('requires two new turns after setup and one record, with the setup visible in the result', () => {
    const check = (replies, records = 1, expectSecondTurn = true) => verdictOf(
      { ...setup(), records, turnsAdded: replies.reduce((a,b) => a + b, 0) },
      { replies, expectSecondTurn, limited: null, chatgptSetup: true },
    );
    expect(check([0, 1, 1])).toMatchObject({ verdict: 'ok', detail: expect.stringContaining('baseline') });
    for (const replies of [[0], [0, 0], [0, 1], [0, 0, 1], [0, 1, 0]]) {
      expect(check(replies).verdict).toBe('inconclusive');
    }
    expect(check([0, 1, 1], 1, false).verdict).toBe('inconclusive');
    expect(check([0, 1, 1], 0).verdict).toBe('no_record');
    expect(check([0, 1, 1], 2).verdict).toBe('extra_records');
  });
});

it('recognizes the temporary ChatGPT route followed by creation, never a history selection', async () => {
  const { ChatCaptureSession } = await import('./session');
  const { chatgptSetupReady } = await import('./verdict');
  for (const [local, created] of [[false, true], [true, false], [true, true]]) {
    const s = new ChatCaptureSession('chatgpt', 'https://chatgpt.com/');
    const post = m => s.onPageMessage(JSON.stringify({ v: 1, provider: 'chatgpt', ...m }));
    try {
      s.onKeyboardShown();
      if (local) post({ t: 'path_change', path: '/c/local-test', created: false });
      post({ t: 'path_change', path: '/c/12345678-1234', created });
      post({ t: 'marker_health', matched: true, candidate: 0, counts: [1, 0, 0], account: 'signed_in' });
      expect(chatgptSetupReady(s.log)).toBe(local && created);
      post({ t: 'path_change', path: '/c/87654321-4321', created: false });
      expect(chatgptSetupReady(s.log)).toBe(false);
    } finally {
      await s.shutdown();
    }
  }
});
