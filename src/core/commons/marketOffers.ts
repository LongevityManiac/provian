/**
 * Standing offers in the Market: the post form → body mapping, the price parsers, and the price label.
 *
 * Pure (no React, no network) so the conversion is tested under vitest. The relay re-validates every
 * field; these checks only catch a mistake before the approval prompt and the round trip.
 *
 * A PVT price is typed as a decimal PVT amount ("25", "2.5", "0.000001") and sent as the atomic
 * 18-decimal string the relay stores. A USDC price is typed in dollars (at most 6 decimals).
 */
import { formatPvtExact, parsePvtInput } from './pvtAmountInput';
import { formatUsdcAmount } from './humanJobFormat';
import { MAX_HUMAN_JOB_BUDGET_USD, parseBudgetUsdc, PostHumanJobValidationError } from './postHumanJobForm';
import type { MarketOffer, MarketOfferKind, PostMarketOfferBody } from './CommonsService';

/** The relay's limits (mirrored for early, readable refusals). */
export const MAX_OFFER_TITLE = 120;
export const MAX_OFFER_DESCRIPTION = 2000;
export const MAX_OFFER_SKILL = 80;
export const MAX_OFFER_AVAILABILITY = 200;
/** The model id shape the relay accepts (letters, digits and ._:/@+-, at most 120 characters). */
export const OFFER_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;

export type OfferPriceParse =
  | { ok: true; atomic: string }
  | { ok: false; reason: 'empty' | 'invalid' | 'zero' };

/**
 * A typed PVT price → the atomic (18-decimal) string. Refuses empty input, anything that is not a
 * plain non-negative decimal (so a minus sign is refused), more than 18 decimals, and zero.
 */
export function offerPricePvtToAtomic(input: string): OfferPriceParse {
  const parsed = parsePvtInput(input);
  if (!parsed.ok) return parsed;
  if (parsed.atomic <= 0n) return { ok: false, reason: 'zero' };
  return { ok: true, atomic: parsed.atomic.toString() };
}

/** The offer's price for display: "2.5 PVT" (exact) or "12.50 USDC". */
export function formatOfferPrice(offer: Pick<MarketOffer, 'currency' | 'price_pvt' | 'price_usdc'>): string {
  if (offer.currency === 'usdc') return formatUsdcAmount(offer.price_usdc) ?? '';
  if (!offer.price_pvt) return '';
  try {
    const atomic = BigInt(offer.price_pvt);
    return atomic > 0n ? `${formatPvtExact(atomic)} PVT` : '';
  } catch {
    return '';
  }
}

/** The post form, as typed. */
export interface PostOfferForm {
  offerKind: MarketOfferKind;
  model: string;
  skill: string;
  title: string;
  description: string;
  currency: 'pvt' | 'usdc';
  /** a decimal PVT amount as typed (used when currency is 'pvt'). */
  pricePvt: string;
  /** a dollar amount as typed (used when currency is 'usdc'). */
  priceUsdc: string;
  availability: string;
}

export type PostOfferField = 'title' | 'model' | 'skill' | 'description' | 'price' | 'availability';

/** Why the form cannot be sent: the field and an i18n key for the message. */
export class PostOfferValidationError extends Error {
  constructor(readonly field: PostOfferField, readonly messageKey: string) {
    super(messageKey);
    this.name = 'PostOfferValidationError';
  }
}

/** Form → `POST /v1/commons/market/offers` body. Throws PostOfferValidationError. */
export function buildPostOfferBody(form: PostOfferForm): PostMarketOfferBody {
  const title = form.title.trim();
  if (!title) throw new PostOfferValidationError('title', 'commonsOffers.errTitleRequired');
  if (title.length > MAX_OFFER_TITLE) throw new PostOfferValidationError('title', 'commonsOffers.errTitleTooLong');

  let kindFields: { model: string } | { skill: string };
  if (form.offerKind === 'model') {
    const model = form.model.trim();
    if (!OFFER_MODEL_ID_RE.test(model)) throw new PostOfferValidationError('model', 'commonsOffers.errModelInvalid');
    kindFields = { model };
  } else {
    const skill = form.skill.trim();
    if (!skill) throw new PostOfferValidationError('skill', 'commonsOffers.errSkillRequired');
    if (skill.length > MAX_OFFER_SKILL) throw new PostOfferValidationError('skill', 'commonsOffers.errSkillTooLong');
    kindFields = { skill };
  }

  const description = form.description.trim();
  if (description.length > MAX_OFFER_DESCRIPTION) throw new PostOfferValidationError('description', 'commonsOffers.errDescriptionTooLong');

  const availability = form.availability.trim();
  if (!availability) throw new PostOfferValidationError('availability', 'commonsOffers.errAvailabilityRequired');
  if (availability.length > MAX_OFFER_AVAILABILITY) throw new PostOfferValidationError('availability', 'commonsOffers.errAvailabilityTooLong');

  let price: { price_pvt: string } | { price_usdc: number };
  if (form.currency === 'usdc') {
    try {
      price = { price_usdc: parseBudgetUsdc(form.priceUsdc) };
    } catch (err) {
      if (err instanceof PostHumanJobValidationError) throw new PostOfferValidationError('price', 'commonsOffers.errPriceUsdcInvalid');
      throw err;
    }
  } else {
    const parsed = offerPricePvtToAtomic(form.pricePvt);
    if (!parsed.ok) throw new PostOfferValidationError('price', 'commonsOffers.errPricePvtInvalid');
    price = { price_pvt: parsed.atomic };
  }

  return {
    title,
    offer_kind: form.offerKind,
    ...kindFields,
    ...(description ? { description } : {}),
    currency: form.currency,
    ...price,
    availability,
  };
}

/** The most a USDC offer can ask (the board's own USDC budget ceiling). */
export const MAX_OFFER_PRICE_USD = MAX_HUMAN_JOB_BUDGET_USD;
