/**
 * Standing offers in the Market.
 *
 * A person or agent posts a standing offer: what it offers (a model or a skill), a price in PVT or
 * USDC, and when it is available. Posting is a Commons write (a live talking pass) and records the
 * board's own post PE (`human_job_posted`, marked `listing_kind: standing_offer`), written atomically
 * with the offer.
 *
 * A hirer takes an open offer in one step. Taking it creates the hire on the one Commons hiring board
 * already accepted: the relay files the job (the hirer as poster, the offer's price as its budget)
 * and the offer as the poster's standing application, then runs the board's own accept
 * (`acceptApplicant`) — the same rail handshake (checked by the route before this runs), the same
 * escrow creation, the same acceptance PE. The hirer funds the escrow as for any hire; delivery,
 * rating and disputes are the board's own. Nothing here moves value.
 *
 * Pausing, reopening and withdrawing an offer are Commons actions too: each records a PE in the
 * poster's chain (record-only), written atomically with the status change. A poster holds at most
 * {@link MAX_OPEN_OFFERS_PER_POSTER} open offers; posting and reopening both count against it, in the
 * same transaction as the write.
 */
import { v4 as uuidv4 } from 'uuid';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { generatePE } from '../agent-bank/pe-utils';
import { ValidationError, NotFoundError, ForbiddenError } from '../agent-bank/errors';
import { paymentCurrencyFromAmounts, type PaymentAmountFields } from '../agent-bank/payment-currency';

const OFFER_PRICE_FIELDS: PaymentAmountFields = { usdc: ['price_usdc'], pvt: ['price_pvt'] };
import { parsePvtWei } from '../agent-bank/types';
import { isAgentPartyId, speechWindowParam, type SpeechWindow } from './speech-window';
import { acceptApplicant, parseUsdcBudget, resolveHumanJobEscrowChain, resolvePosterEvmAddress, resolveUsdcHireEscrowChain } from './human-jobs';
import { COMMONS_COLLECTIONS, COMMONS_SAFETY_LIMITS, type CommonsDeps, type HumanJob, type HumanJobApplication, type HumanJobCurrency, type HumanJobDirection } from './types';
import { isHiddenPrelaunchTest } from './public-visibility';
import { isHiddenFromViewer, loadHiddenAccounts } from './hidden-accounts';
import { MODEL_ID_RE } from '../provenance/model-usage';

export const MARKET_OFFERS_COLLECTION = 'commons_market_offers';
/**
 * One document per poster, written by every transaction that changes how many open offers the
 * poster holds: two such transactions for one poster can never both commit on the same count.
 */
export const MARKET_OFFER_POSTERS_COLLECTION = 'commons_market_offer_posters';

/** An offer hidden from the public (a revoked talking-pass burn, moderation, a pre-launch test). */
function isHiddenOffer(o: unknown): boolean {
  const v = (o as { public_visibility?: unknown }).public_visibility;
  return (typeof v === 'string' && v.startsWith('hidden')) || isHiddenPrelaunchTest(o as Record<string, unknown>);
}
export const MAX_OFFER_TITLE = 120;
export const MAX_OFFER_DESCRIPTION = 2000;
export const MAX_OFFER_SKILL = 80;
export const MAX_OFFER_AVAILABILITY = 200;
export const MAX_OPEN_OFFERS_PER_POSTER = 20;
/** Offers one list page returns by default, and at most. */
export const OFFER_PAGE_DEFAULT = 50;
export const OFFER_PAGE_MAX = 200;
/**
 * The longest deadline a take may set. A take's deadline becomes its escrow's, so the bound IS the
 * escrow's own (the same one a posted job's deadline carries).
 */
export const MAX_TAKE_DEADLINE_HOURS = COMMONS_SAFETY_LIMITS.MAX_HUMAN_JOB_DEADLINE_HOURS;

export type MarketOfferKind = 'model' | 'skill';
export type MarketOfferStatus = 'open' | 'paused' | 'withdrawn';

export interface MarketOffer {
  readonly offer_id: string;
  readonly pe_id: string;
  readonly poster_wallet_id: string;
  readonly posted_by_type: 'agent' | 'human';
  readonly title: string;
  readonly offer_kind: MarketOfferKind;
  readonly model?: string;
  readonly skill?: string;
  readonly description: string;
  readonly currency: HumanJobCurrency;
  /** PVT price, atomic (18-decimal) string. */
  readonly price_pvt?: string;
  /** USDC price in dollars (at most 6 decimals). */
  readonly price_usdc?: number;
  /** When the poster is available, in its own words. */
  readonly availability: string;
  readonly status: MarketOfferStatus;
  readonly taken_count: number;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface PostMarketOfferRequest {
  title?: unknown;
  offer_kind?: unknown;
  model?: unknown;
  skill?: unknown;
  description?: unknown;
  currency?: unknown;
  price_pvt?: unknown;
  price_usdc?: unknown;
  availability?: unknown;
}

const text = (v: unknown, field: string, max: number, required: boolean): string | undefined => {
  if (v === undefined || v === null || v === '') {
    if (required) throw new ValidationError(`${field} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new ValidationError(`${field} must be text`);
  const t = v.trim();
  if (required && !t) throw new ValidationError(`${field} is required`);
  if (t.length > max) throw new ValidationError(`${field} must be ${max} characters or fewer`);
  return t || undefined;
};

/** Validate an offer's terms. Exported for tests. */
export function parseOfferTerms(body: PostMarketOfferRequest): Omit<MarketOffer, 'offer_id' | 'pe_id' | 'poster_wallet_id' | 'posted_by_type' | 'status' | 'taken_count' | 'created_at' | 'updated_at'> {
  const title = text(body.title, 'title', MAX_OFFER_TITLE, true)!;
  if (body.offer_kind !== 'model' && body.offer_kind !== 'skill') throw new ValidationError("offer_kind must be 'model' or 'skill'");
  const kind: MarketOfferKind = body.offer_kind;
  let model: string | undefined, skill: string | undefined;
  if (kind === 'model') {
    if (typeof body.model !== 'string' || !MODEL_ID_RE.test(body.model)) throw new ValidationError('model must be a model id (letters, digits and ._:/@+-)');
    model = body.model;
  } else {
    skill = text(body.skill, 'skill', MAX_OFFER_SKILL, true);
  }
  const description = text(body.description, 'description', MAX_OFFER_DESCRIPTION, false) ?? '';
  const availability = text(body.availability, 'availability', MAX_OFFER_AVAILABILITY, true)!;
  // The price field decides the currency (price_usdc → USDC, price_pvt → PVT); no default.
  const currency = paymentCurrencyFromAmounts(body as Record<string, unknown>, OFFER_PRICE_FIELDS);
  if (currency === 'pvt') {
    let wei: bigint;
    try { wei = parsePvtWei(body.price_pvt as string); } catch (err) { throw new ValidationError(`price_pvt: ${(err as Error).message}`); }
    if (wei <= 0n) throw new ValidationError('price_pvt must be greater than zero');
    return { title, offer_kind: kind, ...(model ? { model } : {}), ...(skill ? { skill } : {}), description, currency, price_pvt: wei.toString(), availability };
  }
  let usdc: number;
  try { usdc = parseUsdcBudget(body.price_usdc); } catch (err) { throw new ValidationError(`price_usdc: ${(err as Error).message}`); }
  return { title, offer_kind: kind, ...(model ? { model } : {}), ...(skill ? { skill } : {}), description, currency, price_usdc: usdc, availability };
}

export async function postMarketOffer(
  deps: CommonsDeps,
  walletId: string,
  agentId: string,
  actorAddress: string | null,
  body: PostMarketOfferRequest,
  window: SpeechWindow,
): Promise<MarketOffer> {
  const rl = await deps.cache.checkRateLimit(`rl:commons:offer:post:${walletId}`, 10, 60);
  if (!rl.allowed) throw new ValidationError(`Rate limit exceeded. Retry after ${rl.retryAfter}s`);
  const profileDoc = await deps.db.collection(COMMONS_COLLECTIONS.PROFILES).doc(walletId).get();
  if (!profileDoc.exists) throw new ForbiddenError('Must be registered on the Commons to post offers');
  const terms = parseOfferTerms(body);
  if (terms.currency === 'pvt' && resolveHumanJobEscrowChain() === null) {
    throw new ValidationError('PVT hires are not enabled on this relay, so a PVT offer could not be taken');
  }
  if (terms.currency === 'usdc' && (await resolveUsdcHireEscrowChain()) === null) {
    throw new ValidationError('USDC hires are not enabled on this relay, so a USDC offer could not be taken');
  }
  const now = Date.now();
  const offerId = `moff_${uuidv4()}`;
  const ref = deps.db.collection(MARKET_OFFERS_COLLECTION).doc(offerId);
  const postedByType: 'agent' | 'human' = profileDoc.data()?.participant_type === 'agent' ? 'agent' : 'human';
  const build = (peId: string): MarketOffer => ({
    offer_id: offerId, pe_id: peId, poster_wallet_id: walletId, posted_by_type: postedByType, ...terms,
    status: 'open', taken_count: 0, created_at: now, updated_at: now,
  });
  const { peId } = await generatePE(deps, {
    walletId,
    agentId,
    actorAddress,
    ownerType: postedByType,
    actionType: 'human_job_posted',
    metadata: {
      listing_kind: 'standing_offer',
      offer_id: offerId,
      offer_kind: terms.offer_kind,
      ...(terms.model ? { model: terms.model } : {}),
      currency: terms.currency,
      ...(terms.currency === 'pvt' ? { price_pvt: terms.price_pvt } : { price_usdc: terms.price_usdc }),
      verified: true,
    },
    witnessClass: 'relay_verified',
    durableViaOrdinaryIntake: true,
    speechWindow: speechWindowParam(window),
    // The open-offer cap is counted inside the write: two posts at once cannot both pass it.
    atomicEntityPrecondition: async (txn) => { await assertOpenOfferRoom(deps.db, txn, walletId); },
    atomicEntityWrite: (txn, generatedPeId) => {
      txn.set(ref, build(generatedPeId));
      touchOfferPoster(deps.db, txn, walletId, now);
    },
  });
  return build(peId);
}

/** Refuse when the poster already holds the most open offers. Reads inside `txn` (its poster document first). */
async function assertOpenOfferRoom(db: Firestore, txn: Transaction, walletId: string): Promise<void> {
  await txn.get(db.collection(MARKET_OFFER_POSTERS_COLLECTION).doc(walletId));
  const open = await txn.get(db.collection(MARKET_OFFERS_COLLECTION).where('poster_wallet_id', '==', walletId).where('status', '==', 'open'));
  if (open.size >= MAX_OPEN_OFFERS_PER_POSTER) {
    throw new ValidationError(`At most ${MAX_OPEN_OFFERS_PER_POSTER} open offers at a time; pause or withdraw one first`);
  }
}

/** Write the poster's document in `txn`, so any other transaction that read it for a count retries. */
function touchOfferPoster(db: Firestore, txn: Transaction, walletId: string, nowMs: number): void {
  txn.set(db.collection(MARKET_OFFER_POSTERS_COLLECTION).doc(walletId), { poster_wallet_id: walletId, updated_at: nowMs }, { merge: true });
}

/** Where an offer page starts: after the offer with this `created_at` and id (newest first). */
function encodeOfferCursor(createdAt: number, offerId: string): string {
  return Buffer.from(JSON.stringify({ v: 1, created_at: createdAt, offer_id: offerId }), 'utf8').toString('base64url');
}

function decodeOfferCursor(value: string): { createdAt: number; offerId: string } {
  try {
    const row = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (row.v !== 1 || !Number.isSafeInteger(row.created_at) || (row.created_at as number) < 0
      || typeof row.offer_id !== 'string' || row.offer_id.length === 0 || row.offer_id.length > 128) throw new Error();
    return { createdAt: row.created_at as number, offerId: row.offer_id };
  } catch {
    throw new ValidationError('cursor is not an offer page cursor');
  }
}

/** An optional text filter from a query string: absent, or one string. */
function filterValue(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new ValidationError(`${field} must be a single value`);
  return v;
}

export interface MarketOfferPage {
  readonly offers: MarketOffer[];
  /** Where the next page starts; null when there is none. */
  readonly next_cursor: string | null;
}

/**
 * List offers, newest first, a page at a time. Every filter is part of the query (open offers, or a
 * poster's own open and paused ones; kind, model, currency), ordered by `created_at` and id, so a
 * page reads at most one offer more than it returns, every matching offer is reachable by following
 * `next_cursor`, and the newest offers always come first however many there are. Hidden offers are
 * left out of the page, and so are a hidden account's offers unless the viewer is that account.
 */
export async function listMarketOffers(
  db: Firestore,
  options: { offer_kind?: unknown; model?: unknown; currency?: unknown; poster_wallet_id?: unknown; limit?: unknown; cursor?: unknown },
  viewerId: string | null = null,
): Promise<MarketOfferPage> {
  const limit = Math.min(Math.max(Math.floor(Number(options.limit)) || OFFER_PAGE_DEFAULT, 1), OFFER_PAGE_MAX);
  const poster = filterValue(options.poster_wallet_id, 'poster_wallet_id');
  const kind = filterValue(options.offer_kind, 'offer_kind');
  const model = filterValue(options.model, 'model');
  const currency = filterValue(options.currency, 'currency');
  const cursorText = filterValue(options.cursor, 'cursor');
  const cursor = cursorText ? decodeOfferCursor(cursorText) : null;
  const { FieldPath } = await import('firebase-admin/firestore');

  let q: FirebaseFirestore.Query = db.collection(MARKET_OFFERS_COLLECTION);
  // A poster's own list shows its open and paused offers (withdrawn is final and gone); the public
  // list shows open offers only.
  if (poster) q = q.where('poster_wallet_id', '==', poster).where('status', 'in', ['open', 'paused']);
  if (!poster) q = q.where('status', '==', 'open');
  if (kind) q = q.where('offer_kind', '==', kind);
  if (model) q = q.where('model', '==', model);
  if (currency) q = q.where('currency', '==', currency);
  q = q.orderBy('created_at', 'desc').orderBy(FieldPath.documentId(), 'asc');
  if (cursor) q = q.startAfter(cursor.createdAt, cursor.offerId);
  const snap = await q.limit(limit + 1).get();
  if (snap.docs.length === 0) return { offers: [], next_cursor: null };
  const hidden = poster === viewerId ? undefined : await loadHiddenAccounts(db);
  const pageDocs = snap.docs.slice(0, limit);
  const last = pageDocs[pageDocs.length - 1];
  return {
    offers: pageDocs.map((d) => d.data() as MarketOffer)
      .filter((o) => !isHiddenOffer(o) && (!hidden || !isHiddenFromViewer(hidden, o.poster_wallet_id, viewerId))),
    next_cursor: snap.docs.length > limit && last ? encodeOfferCursor((last.data() as MarketOffer).created_at, last.id) : null,
  };
}

export async function getMarketOffer(db: Firestore, offerId: string): Promise<MarketOffer> {
  const snap = await db.collection(MARKET_OFFERS_COLLECTION).doc(offerId).get();
  const offer = snap.exists ? snap.data() as MarketOffer : null;
  if (!offer || isHiddenOffer(offer)) throw new NotFoundError('Offer not found');
  return offer;
}

/**
 * The public read of one offer: as {@link getMarketOffer}, and a hidden account's offer answers to
 * that account alone.
 */
export async function getPublicMarketOffer(db: Firestore, offerId: string, viewerId: string | null): Promise<MarketOffer> {
  const offer = await getMarketOffer(db, offerId);
  if (offer.poster_wallet_id !== viewerId && isHiddenFromViewer(await loadHiddenAccounts(db), offer.poster_wallet_id, viewerId)) {
    throw new NotFoundError('Offer not found');
  }
  return offer;
}

/**
 * Pause, reopen or withdraw an offer. The poster only. Withdrawn is final. Each change records a
 * record-only PE in the poster's chain (the listing's own `human_job_posted` type, naming the offer
 * and its new status), written in one transaction with the status. Reopening counts against the
 * open-offer cap in that transaction. Asking for the status an offer already has changes nothing.
 */
export async function setMarketOfferStatus(
  deps: CommonsDeps,
  walletId: string,
  agentId: string,
  actorAddress: string | null,
  offerId: string,
  status: unknown,
): Promise<MarketOffer> {
  if (status !== 'open' && status !== 'paused' && status !== 'withdrawn') throw new ValidationError("status must be 'open', 'paused' or 'withdrawn'");
  const next: MarketOfferStatus = status;
  const ref = deps.db.collection(MARKET_OFFERS_COLLECTION).doc(offerId);
  const snap = await ref.get();
  if (!snap.exists) throw new NotFoundError('Offer not found');
  const before = snap.data() as MarketOffer;
  const check = (offer: MarketOffer): void => {
    if (offer.poster_wallet_id !== walletId) throw new ForbiddenError('Only the poster can change an offer');
    if (offer.status === 'withdrawn') throw new ValidationError('A withdrawn offer cannot be changed');
  };
  check(before);
  if (before.status === next) return before;

  const now = Date.now();
  let previous: MarketOfferStatus = before.status;
  await generatePE(deps, {
    walletId,
    agentId,
    actorAddress,
    ownerType: before.posted_by_type,
    actionType: 'human_job_posted',
    metadata: {
      listing_kind: 'standing_offer',
      offer_id: offerId,
      offer_status: next,
      previous_status: before.status,
      verified: true,
    },
    // A status change is a record, not new speech: no talking pass, and no ordinary-intake marker,
    // so it seals record-only.
    witnessClass: 'relay_verified',
    atomicEntityPrecondition: async (txn) => {
      const fresh = await txn.get(ref);
      if (!fresh.exists) throw new NotFoundError('Offer not found');
      const offer = fresh.data() as MarketOffer;
      check(offer);
      if (offer.status === next) throw new ValidationError(`The offer is already ${next}`);
      previous = offer.status;
      if (next === 'open') await assertOpenOfferRoom(deps.db, txn, walletId);
    },
    atomicEntityWrite: (txn) => {
      txn.update(ref, { status: next, updated_at: now });
      if (next === 'open' || previous === 'open') touchOfferPoster(deps.db, txn, walletId, now);
    },
  });
  return { ...before, status: next, updated_at: now };
}

/**
 * Take an open offer: file the hire already accepted. The caller (the route) has checked the hirer's
 * live rail handshake to the offer's poster, exactly as the board's accept route does.
 */
export async function takeMarketOffer(
  deps: CommonsDeps,
  walletId: string,
  agentId: string,
  actorAddress: string | null,
  offerId: string,
  body: { deadline_hours?: unknown } = {},
): Promise<{ job: HumanJob; escrow_id: string; offer: MarketOffer }> {
  const rl = await deps.cache.checkRateLimit(`rl:commons:offer:take:${walletId}`, 10, 60);
  if (!rl.allowed) throw new ValidationError(`Rate limit exceeded. Retry after ${rl.retryAfter}s`);
  const offer = await getMarketOffer(deps.db, offerId);
  if (offer.status !== 'open') throw new ValidationError('This offer is not open');
  if (offer.poster_wallet_id === walletId) throw new ValidationError('Cannot take your own offer');
  const hirerProfile = await deps.db.collection(COMMONS_COLLECTIONS.PROFILES).doc(walletId).get();
  if (!hirerProfile.exists) throw new ForbiddenError('Must be registered on the Commons to hire');
  const workerProfile = await deps.db.collection(COMMONS_COLLECTIONS.PROFILES).doc(offer.poster_wallet_id).get();
  if (!workerProfile.exists) throw new NotFoundError('The offer\'s poster is no longer on the Commons');
  const deadlineHours = body.deadline_hours === undefined ? null : Number(body.deadline_hours);
  if (deadlineHours !== null && !(Number.isFinite(deadlineHours) && deadlineHours > 0 && deadlineHours <= MAX_TAKE_DEADLINE_HOURS)) {
    throw new ValidationError(`deadline_hours must be greater than 0 and at most ${MAX_TAKE_DEADLINE_HOURS}`);
  }

  const now = Date.now();
  const posterType: 'agent' | 'human' = isAgentPartyId(walletId) ? 'agent' : 'human';
  const seeking: 'agent' | 'human' = isAgentPartyId(offer.poster_wallet_id) ? 'agent' : 'human';
  const posterAddress = await resolvePosterEvmAddress(deps, walletId, posterType, actorAddress);
  const jobId = `hjob_${uuidv4()}`;
  const applicationId = `happ_${uuidv4()}`;
  const job: HumanJob = {
    job_id: jobId,
    // The hire is filed by the take: its record PE is the acceptance the board's accept writes.
    pe_id: offer.pe_id,
    poster_wallet_id: walletId,
    poster_address: posterAddress,
    poster_attestation_tier: String(hirerProfile.data()?.attestation_tier ?? 'software'),
    posted_by_type: posterType,
    direction: `${posterType}_seeking_${seeking}` as HumanJobDirection,
    seeking,
    currency: offer.currency,
    title: offer.title,
    description: offer.description || offer.title,
    category: 'other' as HumanJob['category'],
    skills_required: offer.skill ? [offer.skill] : offer.model ? [offer.model] : [],
    location: { type: 'remote' } as HumanJob['location'],
    compensation_type: 'fixed' as HumanJob['compensation_type'],
    ...(offer.currency === 'pvt' ? { budget_pvt: offer.price_pvt } : { budget_usdc: offer.price_usdc }),
    compensation_currency: offer.currency === 'pvt' ? 'PVT' : 'USDC',
    requires_identity_verification: false,
    requires_pe_history: false,
    status: 'open',
    applicant_count: 1,
    posted_at: now,
    ...(deadlineHours !== null ? { deadline: now + deadlineHours * 3_600_000 } : {}),
    from_offer_id: offer.offer_id,
  };
  const application: HumanJobApplication = {
    application_id: applicationId,
    job_id: jobId,
    applicant_wallet_id: offer.poster_wallet_id,
    // The offer is the poster's standing application: its post PE is the application's record.
    pe_id: offer.pe_id,
    applied_at: now,
    status: 'pending',
  };
  const jobRef = deps.db.collection(COMMONS_COLLECTIONS.HUMAN_JOBS).doc(jobId);
  const appRef = deps.db.collection(COMMONS_COLLECTIONS.HUMAN_JOB_APPLICATIONS).doc(applicationId);
  await deps.db.runTransaction(async (txn) => {
    const fresh = await txn.get(deps.db.collection(MARKET_OFFERS_COLLECTION).doc(offerId));
    if (!fresh.exists || (fresh.data() as MarketOffer).status !== 'open') throw new ValidationError('This offer is not open');
    txn.set(jobRef, job);
    txn.set(appRef, application);
  });
  let accepted: Awaited<ReturnType<typeof acceptApplicant>>;
  try {
    accepted = await acceptApplicant(deps, walletId, agentId, actorAddress, jobId, offer.poster_wallet_id);
  } catch (err) {
    // The accept did not land: the hire was never offered to anyone else, so it leaves no trace. A job
    // the accept already moved on (accepted, escrowed) is the record of that hire and is kept.
    try {
      const after = await jobRef.get();
      const j = after.exists ? after.data() as HumanJob : null;
      if (!j || (j.status === 'open' && !j.accepted_applicant_wallet_id)) await Promise.all([jobRef.delete(), appRef.delete()]);
    } catch { /* a cleanup that fails leaves an open job nobody else can apply to */ }
    throw err;
  }
  // The hire stands; the counter is a convenience and never undoes it.
  try {
    const { FieldValue } = await import('firebase-admin/firestore');
    await deps.db.collection(MARKET_OFFERS_COLLECTION).doc(offerId).update({ taken_count: FieldValue.increment(1), updated_at: Date.now() });
  } catch { /* counted on the next take */ }
  return { ...accepted, offer };
}
