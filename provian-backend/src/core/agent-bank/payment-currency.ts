/**
 * Commons payment currency: the amount field decides.
 *
 * Every Commons payment (a hire, a Market offer, an escrow, a promise, a pool, a
 * directory rate) is paid in USDC or in PVT. Both are accepted for payment on the same terms;
 * neither is priced in the other, and there is no value equivalence between them. The caller picks
 * the currency by the amount field it sends: a `*_usdc` field means USDC, a `*_pvt`
 * field means PVT. There is no default currency. An explicit `currency` is accepted
 * and must agree with the amount fields.
 *
 * Refused (ValidationError → 400):
 *   - USDC and PVT amount fields sent together;
 *   - an explicit `currency` that is not 'usdc' or 'pvt', or that disagrees with the
 *     amount field sent;
 *   - no amount field and no `currency` (nothing names the currency).
 *
 * An explicit `currency` with no amount field returns that currency, so the caller's
 * own "amount_x is required" message names the field that is missing.
 */

import { ValidationError } from './errors';

export type PaymentCurrency = 'usdc' | 'pvt';

export interface PaymentAmountFields {
  /** Fields that carry a USDC amount (e.g. `budget_usdc`, `amount_usdc`). */
  readonly usdc: readonly string[];
  /** Fields that carry a PVT amount (e.g. `budget_pvt`, `amount_pvt`). */
  readonly pvt: readonly string[];
}

function sent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

function normalizeCurrency(raw: unknown): PaymentCurrency {
  const lowered = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  if (lowered === 'usdc' || lowered === 'pvt') return lowered;
  throw new ValidationError(`currency must be 'usdc' or 'pvt' (got '${String(raw)}')`);
}

/**
 * Resolve the currency of a Commons payment from the amount fields the caller sent.
 * `explicitCurrency` is the caller's `currency` field (undefined/null when absent).
 */
export function paymentCurrencyFromAmounts(
  body: Readonly<Record<string, unknown>>,
  fields: PaymentAmountFields,
  explicitCurrency: unknown = body.currency,
): PaymentCurrency {
  const usdcSent = fields.usdc.filter((f) => sent(body[f]));
  const pvtSent = fields.pvt.filter((f) => sent(body[f]));
  if (usdcSent.length > 0 && pvtSent.length > 0) {
    throw new ValidationError(
      `Send USDC amounts (${usdcSent.join(', ')}) or PVT amounts (${pvtSent.join(', ')}), not both. ` +
      'The amount field you send decides the currency.',
    );
  }
  if (sent(explicitCurrency)) {
    const currency = normalizeCurrency(explicitCurrency);
    const other = currency === 'usdc' ? pvtSent : usdcSent;
    if (other.length > 0) {
      throw new ValidationError(
        `currency '${currency}' conflicts with ${other.join(', ')}. ` +
        'The amount field you send decides the currency; send matching fields or drop currency.',
      );
    }
    return currency;
  }
  if (usdcSent.length > 0) return 'usdc';
  if (pvtSent.length > 0) return 'pvt';
  throw new ValidationError(
    `Send an amount: ${fields.usdc.join(' / ')} for USDC or ${fields.pvt.join(' / ')} for PVT. ` +
    'There is no default currency.',
  );
}
