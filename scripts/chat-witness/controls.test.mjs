import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { find, focusedDraft, pageObstacle, waitForComposer } from './controls';
import { verdictOf } from './verdict';

function fixture() {
  const box = {
    tagName: 'TEXTAREA', value: '', getAttribute: () => null,
    matches: sel => sel === 'textarea', contains: el => box === el,
    getBoundingClientRect: () => ({ left: 10, top: 15, width: 100, height: 40 }),
  };
  const document = {
    activeElement: box, readyState: 'complete', title: 'Chat',
    querySelectorAll: () => [box], querySelector: () => null,
    elementFromPoint: () => box,
  };
  const window = { __provianTurnWatch: true };
  const getComputedStyle = () => ({ opacity: '1', visibility: 'visible' });
  const page = { evaluate: async script => runInNewContext(script, { document, window, getComputedStyle }) };
  return { page, document, window, box };
}

describe('chat canary controls', () => {
  afterEach(() => vi.useRealTimers());

  it('waits for the watcher and ignores hidden sizing copies and covered controls', async () => {
    const { page, document, window, box } = fixture();
    window.__provianTurnWatch = false;
    expect(await find(page, ['textarea'], true)).toBeNull();
    window.__provianTurnWatch = true;
    document.elementFromPoint = () => null;
    expect(await find(page, ['textarea'], true)).toBeNull();
    document.elementFromPoint = () => box;
    expect(await find(page, ['textarea'], true)).toMatchObject({ x: 60, y: 35 });
  });

  it('reacquires a disappearing editor and waits through page replacement', async () => {
    vi.useFakeTimers();
    const { page, document, box } = fixture();
    const result = waitForComposer(page, ['textarea'], 3000);
    await vi.advanceTimersByTimeAsync(500);
    document.elementFromPoint = () => null;
    await vi.advanceTimersByTimeAsync(500);
    document.elementFromPoint = () => box;
    box.getBoundingClientRect = () => ({ left: 10, top: 90, width: 100, height: 40 });
    await vi.advanceTimersByTimeAsync(1250);
    expect(await result).toMatchObject({ y: 110 });
  });

  it('requires the exact synthetic draft in the focused editor', async () => {
    const { page, document, box } = fixture();
    expect(await focusedDraft(page, ['textarea'], '')).toBe(true);
    box.value = 'other draft';
    expect(await focusedDraft(page, ['textarea'], '')).toBe(false);
    expect(await focusedDraft(page, ['textarea'], 'test')).toBe(false);
    box.value = 'test';
    expect(await focusedDraft(page, ['textarea'], 'test')).toBe(true);
    document.activeElement = null;
    expect(await focusedDraft(page, ['textarea'], 'test')).toBe(false);
  });

  it('distinguishes a provider challenge from a failed marker', async () => {
    const { page, document } = fixture();
    expect(await pageObstacle(page)).toBeNull();
    document.title = 'Just a moment...';
    expect(await pageObstacle(page)).toContain('verification');
  });
});

describe('one record is insufficient without observed turns', () => {
  it.each([
    [[0, 1], 1, 'inconclusive'], [[0], 1, 'inconclusive'], [[1], 1, 'inconclusive'],
    [[1, 0], 1, 'inconclusive'], [[1, 1], 0, 'no_record'], [[1, 1], 2, 'extra_records'],
    [[1, 1], 1, 'ok'],
  ])('classifies %j and %i record(s) as %s', (replies, records, verdict) => {
    expect(verdictOf({ records, markerVerdicts: [] }, { replies, expectSecondTurn: true, limited: null }).verdict).toBe(verdict);
  });

  it('allows a single observed voice turn', () => {
    expect(verdictOf({ records: 1, markerVerdicts: [] }, { replies: [1], expectSecondTurn: false, limited: null }).verdict).toBe('ok');
  });
});
