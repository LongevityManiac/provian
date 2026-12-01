/**
 * Commons payment currency: the amount field decides, no default.
 *
 * RED controls are in-suite: `legacyHireDefault` is the rule human jobs used before
 * (no field → PVT; both fields → PVT, USDC silently dropped). The suite shows it
 * accepting the two inputs the shared rule must refuse, so the refusals below are
 * not vacuous.
 */

import { paymentCurrencyFromAmounts, type PaymentAmountFields } from './payment-currency';
import { ValidationError } from './errors';

const HIRE: PaymentAmountFields = { usdc: ['budget_usdc'], pvt: ['budget_pvt'] };
const PROMISE: PaymentAmountFields = { usdc: ['principal_usdc', 'repay_usdc'], pvt: ['principal_pvt', 'repay_pvt'] };

function legacyHireDefault(body: Record<string, unknown>): 'usdc' | 'pvt' {
  return (body.currency as 'usdc' | 'pvt' | undefined)
    ?? (body.budget_usdc !== undefined && body.budget_pvt === undefined ? 'usdc' : 'pvt');
}

function refused(body: Record<string, unknown>, fields: PaymentAmountFields = HIRE): string {
  try {
    paymentCurrencyFromAmounts(body, fields);
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    return (err as Error).message;
  }
  throw new Error(`expected a refusal for ${JSON.stringify(body)}`);
}

describe('paymentCurrencyFromAmounts', () => {
  it('the amount field decides the currency', () => {
    expect(paymentCurrencyFromAmounts({ budget_usdc: 40 }, HIRE)).toBe('usdc');
    expect(paymentCurrencyFromAmounts({ budget_pvt: '1000000000000000000' }, HIRE)).toBe('pvt');
    expect(paymentCurrencyFromAmounts({ principal_usdc: 10, repay_usdc: 11 }, PROMISE)).toBe('usdc');
    expect(paymentCurrencyFromAmounts({ principal_pvt: '1', repay_pvt: '2' }, PROMISE)).toBe('pvt');
  });

  it('a USDC caller that omits currency keeps working', () => {
    expect(paymentCurrencyFromAmounts({ budget_usdc: 0.5 }, HIRE)).toBe('usdc');
    expect(paymentCurrencyFromAmounts({ amount_usdc: 50 }, { usdc: ['amount_usdc'], pvt: ['amount_pvt'] })).toBe('usdc');
  });

  it('an explicit currency that agrees is accepted, case-insensitively', () => {
    expect(paymentCurrencyFromAmounts({ currency: 'usdc', budget_usdc: 40 }, HIRE)).toBe('usdc');
    expect(paymentCurrencyFromAmounts({ currency: 'PVT', budget_pvt: '5' }, HIRE)).toBe('pvt');
  });

  it('an explicit currency with no amount returns it, so the caller names the missing field', () => {
    expect(paymentCurrencyFromAmounts({ currency: 'usdc' }, HIRE)).toBe('usdc');
    expect(paymentCurrencyFromAmounts({ currency: 'pvt' }, HIRE)).toBe('pvt');
  });

  it('refuses both currencies together', () => {
    expect(refused({ budget_usdc: 40, budget_pvt: '5' })).toMatch(/not both/);
    expect(refused({ principal_usdc: 10, repay_pvt: '2' }, PROMISE)).toMatch(/not both/);
  });

  it('refuses an explicit currency that disagrees with the amount field', () => {
    expect(refused({ currency: 'pvt', budget_usdc: 40 })).toMatch(/conflicts with budget_usdc/);
    expect(refused({ currency: 'usdc', budget_pvt: '5' })).toMatch(/conflicts with budget_pvt/);
  });

  it('refuses an unknown currency', () => {
    expect(refused({ currency: 'usd', budget_usdc: 40 })).toMatch(/currency must be/);
  });

  it('has no default: nothing named is refused', () => {
    expect(refused({})).toMatch(/no default currency/);
    expect(refused({ budget_usdc: null, budget_pvt: '' })).toMatch(/no default currency/);
  });

  it('RED control: the old hire rule accepted both inputs this rule refuses', () => {
    // No field → the old rule silently chose PVT.
    expect(legacyHireDefault({})).toBe('pvt');
    // Both fields → the old rule chose PVT and dropped the USDC amount.
    expect(legacyHireDefault({ budget_usdc: 40, budget_pvt: '5' })).toBe('pvt');
    // The shared rule refuses both.
    refused({});
    refused({ budget_usdc: 40, budget_pvt: '5' });
  });
});
