/**
 * A want's money line shows the ceilings it carries, in the currencies it names. A USDC-only want
 * never reads as a PVT post, and a want with both shows both.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { wantMoney } from './workBoardState';

const PVT_20 = (20n * 10n ** 18n).toString();
const LOCALES = resolve(__dirname, '../../i18n/locales');

describe('the want card\'s money line', () => {
  it('shows USDC when the want names USDC, PVT when it names PVT, both when it names both', () => {
    expect(wantMoney({ budget_max_pvt: null, budget_max_usdc: 25 })).toEqual({ key: 'work.openToOffersUpToAmount', values: { amount: '25 USDC' } });
    expect(wantMoney({ budget_max_pvt: PVT_20, budget_max_usdc: null })).toEqual({ key: 'work.openToOffersUpTo', values: { amount: '20' } });
    expect(wantMoney({ budget_max_pvt: PVT_20, budget_max_usdc: 12.5 })).toEqual({ key: 'work.openToOffersUpToBoth', values: { pvt: '20', usdc: '12.50 USDC' } });
    expect(wantMoney({ budget_max_pvt: null })).toEqual({ key: 'work.openToOffers' });
  });

  it('RED: a USDC-only want never takes the PVT line', () => {
    const line = wantMoney({ budget_max_pvt: null, budget_max_usdc: 40 });
    expect(line.key).not.toBe('work.openToOffersUpTo');
    expect(line.key).not.toBe('work.openToOffers');
  });

  it('every locale carries the lines, with the values each one fills', () => {
    const files = ['en', 'es', 'fr', 'hi', 'id', 'ja', 'ko', 'pt', 'sw', 'tl', 'vi', 'zh'];
    for (const f of files) {
      const work = (JSON.parse(readFileSync(resolve(LOCALES, `${f}.json`), 'utf8')) as { work: Record<string, string> }).work;
      expect(work.openToOffersUpToAmount, f).toContain('{{amount}}');
      expect(work.openToOffersUpToBoth, f).toContain('{{pvt}}');
      expect(work.openToOffersUpToBoth, f).toContain('{{usdc}}');
      expect(work.errChooseCurrency, f).toBeTruthy();
    }
  });
});
