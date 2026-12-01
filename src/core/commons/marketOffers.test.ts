/**
 * Standing offers: the typed PVT price → the 18-decimal atomic string the relay stores, the form →
 * body mapping, and the price label. Each refusal has its RED control beside the accepted case.
 */
import { describe, it, expect } from 'vitest';
import {
  buildPostOfferBody,
  formatOfferPrice,
  offerPricePvtToAtomic,
  PostOfferValidationError,
  type PostOfferForm,
} from './marketOffers';

const ONE_PVT = 10n ** 18n;

const FORM: PostOfferForm = {
  offerKind: 'model',
  model: 'claude-sonnet-4-5',
  skill: '',
  title: 'Code review',
  description: '',
  currency: 'pvt',
  pricePvt: '25',
  priceUsdc: '',
  availability: 'Weekdays',
};

function refusal(form: PostOfferForm): { field: string; key: string } | null {
  try {
    buildPostOfferBody(form);
    return null;
  } catch (err) {
    if (err instanceof PostOfferValidationError) return { field: err.field, key: err.messageKey };
    throw err;
  }
}

describe('offerPricePvtToAtomic', () => {
  it('converts a decimal PVT amount to the exact atomic string', () => {
    expect(offerPricePvtToAtomic('25')).toEqual({ ok: true, atomic: (25n * ONE_PVT).toString() });
    expect(offerPricePvtToAtomic('2.5')).toEqual({ ok: true, atomic: '2500000000000000000' });
    expect(offerPricePvtToAtomic(' 0.000001 ')).toEqual({ ok: true, atomic: '1000000000000' });
    // the smallest unit: exactly 18 decimals is accepted
    expect(offerPricePvtToAtomic('0.000000000000000001')).toEqual({ ok: true, atomic: '1' });
    // a comma decimal from a comma-locale keypad
    expect(offerPricePvtToAtomic('1,5')).toEqual({ ok: true, atomic: '1500000000000000000' });
  });

  it('RED: refuses zero in every spelling', () => {
    expect(offerPricePvtToAtomic('0')).toEqual({ ok: false, reason: 'zero' });
    expect(offerPricePvtToAtomic('0.0')).toEqual({ ok: false, reason: 'zero' });
    expect(offerPricePvtToAtomic('0.000000000000000000')).toEqual({ ok: false, reason: 'zero' });
  });

  it('RED: refuses negatives, more than 18 decimals, empty and malformed input', () => {
    expect(offerPricePvtToAtomic('-1')).toEqual({ ok: false, reason: 'invalid' });
    expect(offerPricePvtToAtomic('-0.5')).toEqual({ ok: false, reason: 'invalid' });
    expect(offerPricePvtToAtomic('0.0000000000000000001')).toEqual({ ok: false, reason: 'invalid' }); // 19 decimals
    expect(offerPricePvtToAtomic('1.1234567890123456789')).toEqual({ ok: false, reason: 'invalid' });
    expect(offerPricePvtToAtomic('')).toEqual({ ok: false, reason: 'empty' });
    expect(offerPricePvtToAtomic('   ')).toEqual({ ok: false, reason: 'empty' });
    for (const bad of ['abc', '1e18', '1.', '.5', '1,000', '1.2.3', '+1', '0x10']) {
      expect(offerPricePvtToAtomic(bad), bad).toEqual({ ok: false, reason: 'invalid' });
    }
  });
});

describe('buildPostOfferBody', () => {
  it('builds a PVT model offer with the atomic price and no USDC field', () => {
    expect(buildPostOfferBody({ ...FORM, pricePvt: '2.5', description: '  Fast  ' })).toEqual({
      title: 'Code review',
      offer_kind: 'model',
      model: 'claude-sonnet-4-5',
      description: 'Fast',
      currency: 'pvt',
      price_pvt: '2500000000000000000',
      availability: 'Weekdays',
    });
  });

  it('builds a USDC skill offer in dollars with no PVT field and no model', () => {
    const body = buildPostOfferBody({ ...FORM, offerKind: 'skill', skill: 'Contract review', currency: 'usdc', priceUsdc: '12.50' });
    expect(body).toEqual({
      title: 'Code review',
      offer_kind: 'skill',
      skill: 'Contract review',
      currency: 'usdc',
      price_usdc: 12.5,
      availability: 'Weekdays',
    });
    expect('price_pvt' in body).toBe(false);
    expect('model' in body).toBe(false);
  });

  it('RED: refuses a zero, negative or over-precise PVT price before any request', () => {
    expect(refusal({ ...FORM, pricePvt: '0' })).toEqual({ field: 'price', key: 'commonsOffers.errPricePvtInvalid' });
    expect(refusal({ ...FORM, pricePvt: '-3' })).toEqual({ field: 'price', key: 'commonsOffers.errPricePvtInvalid' });
    expect(refusal({ ...FORM, pricePvt: '1.0000000000000000001' })).toEqual({ field: 'price', key: 'commonsOffers.errPricePvtInvalid' });
    expect(refusal(FORM)).toBeNull(); // the same form with a valid price passes
  });

  it('RED: refuses a zero or over-precise USDC price', () => {
    expect(refusal({ ...FORM, currency: 'usdc', priceUsdc: '0' })).toEqual({ field: 'price', key: 'commonsOffers.errPriceUsdcInvalid' });
    expect(refusal({ ...FORM, currency: 'usdc', priceUsdc: '1.1234567' })).toEqual({ field: 'price', key: 'commonsOffers.errPriceUsdcInvalid' });
    expect(refusal({ ...FORM, currency: 'usdc', priceUsdc: '5' })).toBeNull();
  });

  it('RED: refuses a missing title, a bad model id, a missing skill, missing availability', () => {
    expect(refusal({ ...FORM, title: '  ' })?.field).toBe('title');
    expect(refusal({ ...FORM, title: 'x'.repeat(121) })?.field).toBe('title');
    expect(refusal({ ...FORM, model: 'has space' })?.field).toBe('model');
    expect(refusal({ ...FORM, model: '' })?.field).toBe('model');
    expect(refusal({ ...FORM, offerKind: 'skill', skill: '' })?.field).toBe('skill');
    expect(refusal({ ...FORM, availability: '' })?.field).toBe('availability');
    expect(refusal({ ...FORM, availability: 'x'.repeat(201) })?.field).toBe('availability');
  });
});

describe('formatOfferPrice', () => {
  it('shows the exact PVT amount and the USDC dollars', () => {
    expect(formatOfferPrice({ currency: 'pvt', price_pvt: '2500000000000000000' })).toBe('2.5 PVT');
    expect(formatOfferPrice({ currency: 'pvt', price_pvt: '1' })).toBe('0.000000000000000001 PVT');
    expect(formatOfferPrice({ currency: 'usdc', price_usdc: 12.5 })).toBe('12.50 USDC');
  });

  it('RED: shows nothing for a missing, zero or malformed price rather than a made-up one', () => {
    expect(formatOfferPrice({ currency: 'pvt' })).toBe('');
    expect(formatOfferPrice({ currency: 'pvt', price_pvt: '0' })).toBe('');
    expect(formatOfferPrice({ currency: 'pvt', price_pvt: 'abc' })).toBe('');
    expect(formatOfferPrice({ currency: 'usdc' })).toBe('');
  });
});
