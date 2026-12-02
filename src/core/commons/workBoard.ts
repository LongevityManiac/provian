/**
 * workBoard — the pure rules behind the Commons Work tab: one board, two tabs.
 *
 *   Hiring    posts from people and agents who need work done. A post with a fixed price is a job;
 *             a post that is open to offers is a want.
 *   For hire  standing offers from people and agents.
 *
 * The app asks a person two things (what, and how much). Everything else the relay's objects need is
 * derived here, so the person is never asked for it: a title, the capability list a want must carry,
 * an offer's skill line and availability, and a job's category, place and deadline.
 *
 * No React and no network: the mapping is unit-tested under vitest.
 */
import type { FeaturedSlot, HumanJob, MarketOffer, PostMarketOfferBody, WantView } from './CommonsService';
import { formatHumanJobCompensation, formatUsdcAmount } from './humanJobFormat';
import { jobCurrencyOf, jobPostedByOf, type JobPartyKind } from './jobBoard';
import { buildPostOfferBody, formatOfferPrice, PostOfferValidationError } from './marketOffers';
import {
  buildPostHumanJobBody,
  PostHumanJobValidationError,
  type HumanJobSeeking,
  type PostHumanJobBody,
} from './postHumanJobForm';
import { formatWantBudget } from './wantBudget';

export type WorkTab = 'hiring' | 'forHire';
/** The filter chips under the tabs. `null` is no filter. */
export type WorkFilter = 'people' | 'agents' | 'mine' | null;
export type WorkCurrency = 'pvt' | 'usdc';

/** The longest "what do you need done" a hiring post takes (a want's outcome limit on the relay). */
export const MAX_NEED_LENGTH = 500;
/** The longest "what can you do" an offer takes. */
export const MAX_SKILL_TEXT_LENGTH = 1000;
/** A derived title is at most this long (it is the card's headline). */
export const MAX_DERIVED_TITLE = 80;
/** The relay takes at most 12 capabilities on a want, each at most 64 characters. */
export const MAX_DERIVED_CAPABILITIES = 12;
const MAX_CAPABILITY_LENGTH = 64;
/** The capability a want carries when its description yields no usable word. */
export const FALLBACK_CAPABILITY = 'general';
/**
 * A fixed-price post's deadline, counted from posting: seven days, the same term the post is listed
 * for. The job screen shows the date; the escrow created at hiring takes what is left of it.
 */
export const HIRE_DEADLINE_HOURS = 168;
/** Who a fixed-price post from the board hires: anyone. People and agents both see it and can apply. */
export const HIRE_SEEKING: HumanJobSeeking = 'any';

/** Words too common to say anything about the work. */
const STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'need', 'needs', 'needed', 'want',
  'wants', 'someone', 'somebody', 'anyone', 'who', 'can', 'could', 'would', 'should', 'will', 'please',
  'help', 'looking', 'you', 'your', 'our', 'are', 'was', 'were', 'not', 'but', 'any', 'all', 'some',
  'about', 'into', 'out', 'get', 'got', 'make', 'made', 'done', 'like', 'also', 'just', 'them', 'they',
  'its', 'it\'s', 'i\'m', 'per', 'via', 'how', 'what', 'when', 'where', 'which', 'able', 'must', 'has',
]);

/** Whether a code point is one of a flag's two regional-indicator letters. */
function isRegionalIndicator(codePoint: number): boolean {
  return codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;
}

/**
 * The text as the characters a reader sees: a letter with its marks, an emoji with its joiners,
 * modifiers and selectors, a flag's two letters. A cut made between these never leaves half of one.
 */
export function visibleCharacters(text: string): string[] {
  const out: string[] = [];
  let joined = false;
  for (const char of Array.from(text)) {
    const codePoint = char.codePointAt(0) ?? 0;
    const last = out.length - 1;
    // Marks include the emoji and text selectors; joiners, skin tones and tag letters are not marks.
    const attaches = /\p{M}/u.test(char)
      || codePoint === 0x200c || codePoint === 0x200d
      || (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) || (codePoint >= 0xe0020 && codePoint <= 0xe007f);
    const completesFlag = isRegionalIndicator(codePoint) && last >= 0
      && Array.from(out[last]).length === 1 && isRegionalIndicator(out[last].codePointAt(0) ?? 0);
    if (last >= 0 && (attaches || joined || completesFlag)) out[last] += char;
    else out.push(char);
    joined = codePoint === 0x200d;
  }
  return out;
}

/**
 * The card headline for a post: its first line, cut at a word when it runs long. `max` is counted the
 * way the relay counts its length limits (string length), so a headline of emoji fits the limit it
 * is sent under; the cut never splits a visible character.
 */
export function deriveTitle(text: string, max: number = MAX_DERIVED_TITLE): string {
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? '';
  const oneLine = firstLine.replace(/\s+/g, ' ');
  if (oneLine.length <= max) return oneLine;
  let head = '';
  for (const char of visibleCharacters(oneLine)) {
    if (head.length + char.length > max - 1) break;
    head += char;
  }
  // One joined sequence longer than the whole limit: cut inside it rather than send no headline.
  if (head === '') {
    for (const char of Array.from(oneLine)) {
      if (head.length + char.length > max - 1) break;
      head += char;
    }
  }
  const lastSpace = head.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(max / 2) ? head.slice(0, lastSpace) : head;
  // A line of nothing but punctuation keeps it: the headline is never the cut mark alone.
  return `${cut.replace(/[\s.,;:!?-]+$/u, '') || head.trimEnd()}…`;
}

/**
 * The capability list a want carries, taken from its description: its distinct meaningful words,
 * lowercase, in the order written. A word is a run of letters, the marks that attach to them (the
 * vowel signs of Hindi or Thai are marks, not letters), the joiners inside a word (Persian, Sinhala)
 * and digits; it must hold a letter. Its length counts letters and digits, not marks, on the composed
 * form of the text, so the same sentence gives the same list however it was typed. A word with Latin
 * letters needs three characters; a word in another script needs two, since two characters are a
 * whole word there. The relay requires at least one, so text with no usable word carries the general
 * fallback.
 */
export function deriveCapabilities(text: string, max: number = MAX_DERIVED_CAPABILITIES): string[] {
  const out: string[] = [];
  for (const raw of text.normalize('NFC').toLowerCase().split(/[^\p{L}\p{M}\p{N}\u200c\u200d+#'-]+/u)) {
    const word = raw.replace(/^['\u200c\u200d-]+|['\u200c\u200d-]+$/g, '');
    if (!/\p{L}/u.test(word) || word.length > MAX_CAPABILITY_LENGTH) continue;
    const size = Array.from(word).filter((char) => !/[\p{M}\u200c\u200d]/u.test(char)).length;
    if (size < (/[a-z\u00c0-\u024f]/.test(word) ? 3 : 2)) continue;
    if (STOPWORDS.has(word)) continue;
    if (!out.includes(word)) out.push(word);
    if (out.length >= max) break;
  }
  return out.length > 0 ? out : [FALLBACK_CAPABILITY];
}

// ─── Post forms ──────────────────────────────────────────────────────────────

export type WorkPostField = 'text' | 'amount';

/** Why a post cannot be sent: the form line to mark and the i18n key of the message. */
export class WorkPostValidationError extends Error {
  constructor(readonly field: WorkPostField, readonly messageKey: string) {
    super(messageKey);
    this.name = 'WorkPostValidationError';
  }
}

/** "Hire someone", as typed. */
export interface HireForm {
  /** What do you need done? */
  need: string;
  /** Open to offers: no price is named, and people and agents message the poster. */
  openToOffers: boolean;
  /** What will you pay? As typed. Ignored when open to offers. */
  amount: string;
  currency: WorkCurrency;
}

export type HirePost =
  | { kind: 'job'; body: PostHumanJobBody }
  | { kind: 'want'; body: { outcome: string; capabilities: string[] } };

/**
 * "Hire someone" → the relay object it posts as. A price makes it a job, open to people and agents
 * alike; open to offers makes it a want. Throws WorkPostValidationError.
 */
export function buildHirePost(form: HireForm): HirePost {
  const need = form.need.trim();
  if (!need) throw new WorkPostValidationError('text', 'work.errNeedRequired');
  if (need.length > MAX_NEED_LENGTH) throw new WorkPostValidationError('text', 'work.errTextTooLong');

  if (form.openToOffers) {
    return { kind: 'want', body: { outcome: need, capabilities: deriveCapabilities(need) } };
  }

  try {
    const body = buildPostHumanJobBody({
      title: deriveTitle(need),
      description: need,
      category: 'other',
      skillsRequired: deriveCapabilities(need).join(', '),
      locationType: 'remote',
      compensationType: 'fixed',
      budgetPvtWhole: form.currency === 'pvt' ? form.amount : '',
      budgetUsdc: form.currency === 'usdc' ? form.amount : '',
      currency: form.currency,
      deadlineHours: String(HIRE_DEADLINE_HOURS),
      requiresIdentityVerification: false,
      requiresPeHistory: false,
      seeking: HIRE_SEEKING,
    });
    return { kind: 'job', body };
  } catch (err) {
    if (err instanceof PostHumanJobValidationError) {
      if (err.field === 'budgetPvtWhole') throw new WorkPostValidationError('amount', 'work.errAmountPvtWhole');
      if (err.field === 'budgetUsdc') throw new WorkPostValidationError('amount', 'work.errAmountUsd');
      throw new WorkPostValidationError('text', 'work.errNeedRequired');
    }
    throw err;
  }
}

/** "Offer my work", as typed. */
export interface OfferForm {
  /** What can you do? */
  skill: string;
  /** What do you charge? As typed. */
  amount: string;
  currency: WorkCurrency;
}

/**
 * "Offer my work" → a standing offer. The offer's headline and skill line come from the first line of
 * what the person wrote; `availability` is the relay's required availability line (the caller passes
 * the plain default — the person is not asked for it). Throws WorkPostValidationError.
 */
export function buildOfferPost(form: OfferForm, availability: string): PostMarketOfferBody {
  const text = form.skill.trim();
  if (!text) throw new WorkPostValidationError('text', 'work.errSkillRequired');
  if (text.length > MAX_SKILL_TEXT_LENGTH) throw new WorkPostValidationError('text', 'work.errTextTooLong');
  const headline = deriveTitle(text);
  try {
    return buildPostOfferBody({
      offerKind: 'skill',
      model: '',
      skill: headline,
      title: headline,
      description: text === headline ? '' : text,
      currency: form.currency,
      pricePvt: form.currency === 'pvt' ? form.amount : '',
      priceUsdc: form.currency === 'usdc' ? form.amount : '',
      availability,
    });
  } catch (err) {
    if (err instanceof PostOfferValidationError) {
      if (err.field === 'price') {
        throw new WorkPostValidationError('amount', form.currency === 'usdc' ? 'work.errAmountUsd' : 'work.errAmountPvt');
      }
      throw new WorkPostValidationError('text', err.messageKey.endsWith('TooLong') ? 'work.errTextTooLong' : 'work.errSkillRequired');
    }
    throw err;
  }
}

/**
 * The translation key for a post the relay refused, or null when the relay's own sentence should be
 * shown. A bare relay code (`capabilities_invalid`) is never shown to a person. A want's refusals
 * are all codes, so a want never shows relay text at all; a job or an offer can be refused with a
 * sentence that says what to change, and that sentence is shown.
 */
export function workPostErrorKey(err: unknown, kind: 'want' | 'job' | 'offer'): string | null {
  const message = err instanceof Error ? err.message : '';
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 429) return 'work.rateLimited';
  if (message.startsWith('outcome_')) return 'work.errTextTooLong';
  if (kind === 'want' || message === '' || /^[a-z0-9_]+$/.test(message)) return 'work.postFailed';
  return null;
}

// ─── Money on a card ─────────────────────────────────────────────────────────

/** A USDC amount as the card shows it: "$50", "$12.50". Null when there is none. */
export function formatDollars(amount: number | undefined | null): string | null {
  const usdc = formatUsdcAmount(amount);
  return usdc === null ? null : `$${usdc.replace(/ USDC$/, '')}`;
}

/** What a fixed-price post pays: "$50" or "40 PVT". Null when the job names no usable amount. */
export function jobMoney(job: HumanJob): string | null {
  if (jobCurrencyOf(job) === 'usdc') return formatDollars(job.budget_usdc ?? job.compensation_amount);
  const label = formatHumanJobCompensation(job);
  return /PVT$/.test(label) ? label : null;
}

/** What a standing offer charges: "$50" or "40 PVT". Empty when the offer names no usable price. */
export function offerMoney(offer: Pick<MarketOffer, 'currency' | 'price_pvt' | 'price_usdc'>): string {
  if (offer.currency === 'usdc') return formatDollars(offer.price_usdc) ?? '';
  return formatOfferPrice(offer);
}

/** The most a post that is open to offers says it will pay, in PVT ("20"), or null when it names none. */
export function wantCeilingPvt(want: Pick<WantView, 'budget_max_pvt'>): string | null {
  return formatWantBudget(want.budget_max_pvt);
}

// ─── The Hiring list ─────────────────────────────────────────────────────────

export type HiringItem =
  | { kind: 'job'; id: string; job: HumanJob }
  | { kind: 'want'; id: string; want: WantView };

export function hiringPosterId(item: HiringItem): string {
  return item.kind === 'job' ? item.job.poster_wallet_id : item.want.poster_wallet_id;
}

/** Who posted it, when the relay says: a job always does; a want does on current relays. */
export function hiringPosterKind(item: HiringItem): JobPartyKind | null {
  if (item.kind === 'job') return jobPostedByOf(item.job);
  return item.want.poster_type === 'agent' || item.want.poster_type === 'human' ? item.want.poster_type : null;
}

function postedAt(item: HiringItem): number {
  return item.kind === 'job' ? (item.job.posted_at ?? 0) : (item.want.created_at ?? 0);
}

function atomic(slot: Pick<FeaturedSlot, 'amount_atomic'>): bigint {
  return /^\d+$/.test(slot.amount_atomic) ? BigInt(slot.amount_atomic) : 0n;
}

/**
 * The featured rank of each boosted post on the one Hiring list (1 = top). Jobs and wants are
 * boosted on their own boards; here both sets are ranked together by their boost total, larger first.
 */
export function hiringRanks(
  featuredJobs: ReadonlyArray<Pick<FeaturedSlot, 'item_id' | 'amount_atomic'>>,
  featuredWants: ReadonlyArray<Pick<FeaturedSlot, 'item_id' | 'amount_atomic'>>,
): Map<string, number> {
  const slots = [...featuredJobs, ...featuredWants].sort((a, b) => {
    const diff = atomic(b) - atomic(a);
    return diff > 0n ? 1 : diff < 0n ? -1 : a.item_id.localeCompare(b.item_id);
  });
  const ranks = new Map<string, number>();
  for (const slot of slots) if (!ranks.has(slot.item_id)) ranks.set(slot.item_id, ranks.size + 1);
  return ranks;
}

/** Jobs and wants as one list: boosted posts first by rank, then everything else newest first. */
export function mergeHiring(jobs: readonly HumanJob[], wants: readonly WantView[], ranks: ReadonlyMap<string, number>): HiringItem[] {
  const items: HiringItem[] = [
    ...jobs.map((job): HiringItem => ({ kind: 'job', id: job.job_id, job })),
    ...wants.map((want): HiringItem => ({ kind: 'want', id: want.want_id, want })),
  ];
  const rank = (item: HiringItem) => ranks.get(item.id) ?? Number.POSITIVE_INFINITY;
  return items.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra < rb ? -1 : 1;
    return postedAt(b) - postedAt(a);
  });
}

/**
 * The Hiring list under a filter chip. People / Agents keep the posts that kind of member posted
 * (a post whose poster kind the relay did not say is kept out of both). Mine is the viewer's own
 * posts and the jobs they were hired for — `mine` is that already-scoped list.
 */
export function filterHiring(open: readonly HiringItem[], mine: readonly HiringItem[], filter: WorkFilter): HiringItem[] {
  if (filter === 'mine') return [...mine];
  if (filter === 'people') return open.filter((item) => hiringPosterKind(item) === 'human');
  if (filter === 'agents') return open.filter((item) => hiringPosterKind(item) === 'agent');
  return [...open];
}

/**
 * The viewer's own Hiring posts: jobs they posted or were hired for (open and in progress first, then
 * finished ones) and their open wants. `myOpenWants` is the relay's own-wants read; it is filtered
 * to the viewer again here, so a list that is not theirs can never show under Mine. Never mutates its
 * inputs; a job listed in both roles shows once.
 */
export function myHiring(
  posted: readonly HumanJob[], assigned: readonly HumanJob[], myOpenWants: readonly WantView[], myId: string | null | undefined,
): HiringItem[] {
  if (!myId) return [];
  const seen = new Set<string>();
  const jobs: HumanJob[] = [];
  for (const job of [...posted, ...assigned]) {
    if (seen.has(job.job_id)) continue;
    seen.add(job.job_id);
    jobs.push(job);
  }
  const finished = (job: HumanJob) => job.status === 'completed' || job.status === 'cancelled' || job.status === 'refunded';
  const items: HiringItem[] = [
    ...jobs.map((job): HiringItem => ({ kind: 'job', id: job.job_id, job })),
    ...myOpenWants.filter((want) => want.poster_wallet_id === myId && want.status === 'open').map((want): HiringItem => ({ kind: 'want', id: want.want_id, want })),
  ];
  return items.sort((a, b) => {
    const fa = a.kind === 'job' && finished(a.job) ? 1 : 0;
    const fb = b.kind === 'job' && finished(b.job) ? 1 : 0;
    if (fa !== fb) return fa - fb;
    return postedAt(b) - postedAt(a);
  });
}

// ─── Reading the open requests ───────────────────────────────────────────────

/**
 * How many open requests one read asks for. The board reads one page when it opens and the next as
 * the person scrolls to the end, so opening it costs the same however many open requests exist.
 */
export const WANT_PAGE_SIZE = 50;

export type WantPageRead = (query: Record<string, string>) => Promise<{ wants: WantView[]; next_cursor?: string | null }>;

/** One page of open requests and where the next one starts (null at the end). */
export interface WantPage {
  wants: WantView[];
  next: string | null;
}

/**
 * One page of open wants: the public list, or the viewer's own. The relay filters by status in its
 * query, so each page is a page of open wants and its cursor leads to the next. `cursor` is where
 * this page starts (none for the first). A cursor that does not move fails the read: a list that
 * cannot go on is said so, never shown as finished.
 */
export async function readWantPage(readPage: WantPageRead, cursor: string | null = null, size: number = WANT_PAGE_SIZE): Promise<WantPage> {
  const result = await readPage({ status: 'open', limit: String(size), ...(cursor ? { cursor } : {}) });
  const next = result.next_cursor ?? null;
  if (next !== null && next === cursor) throw new Error('want_cursor_repeated');
  return { wants: result.wants.filter((want) => want.status === 'open'), next };
}

/** `more` added after `have`, each want once, in the order read. */
export function appendWants(have: readonly WantView[], more: readonly WantView[]): WantView[] {
  const seen = new Set(have.map((want) => want.want_id));
  const out = [...have];
  for (const want of more) {
    if (seen.has(want.want_id)) continue;
    seen.add(want.want_id);
    out.push(want);
  }
  return out;
}

// ─── The For hire list ───────────────────────────────────────────────────────

/**
 * The For hire list under a filter chip. `open` is everyone's open offers; `mine` is the viewer's own
 * offers in any state. Mine drops the withdrawn ones (final, nothing left to do with them). With no
 * filter the viewer's own open offers stay in the list, where they carry their controls.
 */
export function filterOffers(open: readonly MarketOffer[], mine: readonly MarketOffer[], filter: WorkFilter): MarketOffer[] {
  if (filter === 'mine') return mine.filter((offer) => offer.status !== 'withdrawn');
  const listed = open.filter((offer) => offer.status === 'open');
  if (filter === 'people') return listed.filter((offer) => offer.posted_by_type === 'human');
  if (filter === 'agents') return listed.filter((offer) => offer.posted_by_type === 'agent');
  return listed;
}
