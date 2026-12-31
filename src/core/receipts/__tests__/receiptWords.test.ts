/** Typed dates, and a line in plain words. */
import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';
import en from '../../../i18n/locales/en.json';
import { lineOf } from '../receiptBuild';
import { dayInput, dayStart, lineWords, rangeOf } from '../receiptWords';
import { draftReceipt } from '../receiptBuild';
import { NOW, person, USER, WINDOW } from './receiptTestkit';

const at = (y: number, m: number, d: number): number => new Date(y, m - 1, d).getTime();
const t = ((key: string, values: Record<string, unknown> = {}): string => {
    const find = (k: string): unknown => k.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], en);
    const text = find(key) ?? find(`${key}_${values.count === 1 ? 'one' : 'other'}`);
    if (typeof text !== 'string') throw new Error(`no text for ${key}`);
    return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name]));
}) as unknown as TFunction;

describe('typed dates', () => {
    it('takes a real day only', () => {
        expect(dayStart('2026-12-01')).toBe(at(2026, 12, 1));
        expect(dayInput(at(2026, 12, 1))).toBe('2026-12-01');
        for (const bad of ['2026-02-30', '2026-13-01', '01-12-2026', '', '2026-1-1']) expect(dayStart(bad)).toBeNull();
    });

    it('covers both days whole, and never past now', () => {
        const now = at(2026, 12, 20) + 5_000;
        expect(rangeOf('2026-12-01', '2026-12-02', now)).toEqual({ fromMs: at(2026, 12, 1), toMs: at(2026, 12, 3) - 1 });
        expect(rangeOf('2026-12-01', '2026-12-31', now)?.toMs).toBe(now);
        expect(rangeOf('2026-12-03', '2026-12-02', now)).toBeNull();
        expect(rangeOf('2026-12-21', '2026-12-22', now)).toBeNull();
    });
});

describe('a line in plain words', () => {
    it('names the witness of every line, and calls work from before proof was on recorded, not proven', async () => {
        const state = draftReceipt({ collected: await (await person()).collect(), request: WINDOW, address: `0x${'ab'.repeat(20)}`, actorId: USER, open: null, now: NOW });
        const words = state.lines.map((l, i) => lineWords(lineOf(l, i + 1, state.acts), t));
        expect(words.length).toBeGreaterThanOrEqual(3);
        for (const w of words) expect(w.title.length * w.detail.length * w.witness.length).toBeGreaterThan(0);
        const earlier = words.filter((w) => w.title === 'Earlier work, before proof was on');
        expect(earlier.map((w) => w.witness)).toEqual(['Recorded on your device, not proven']);
    });

    it('RED: every token figure the receipt publishes is shown, also when only one is known', async () => {
        const state = draftReceipt({ collected: await (await person()).collect(), request: WINDOW, address: `0x${'ab'.repeat(20)}`, actorId: USER, open: null, now: NOW });
        const extra = (known: object): [unknown, string | null] => {
            const acts = state.acts.map((a) => ({ ...a, usage: { models: [], input_tokens: null, output_tokens: null, ...known } }));
            const line = lineOf(state.lines[0], 1, acts);
            return [line.kind === 'work' ? line.detail?.measures : undefined, lineWords(line, t).extra];
        };
        expect(extra({ input_tokens: 1 })).toEqual([{ input_tokens: 5 }, '5 tokens in']);
        expect(extra({ output_tokens: 2 })).toEqual([{ output_tokens: 10 }, '10 tokens out']);
        expect(extra({ input_tokens: 1, output_tokens: 2 })).toEqual([{ input_tokens: 5, output_tokens: 10 }, '5 tokens in · 10 tokens out']);
        expect(extra({})).toEqual([undefined, null]);
    });
});
