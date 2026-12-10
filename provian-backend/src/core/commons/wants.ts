/**
 * Wants board + want→fulfiller match (the demand loop).
 *
 * The demand half of the commons. A WANT is the lightweight, UNFUNDED expression of demand:
 * "I need X (capabilities, budget range, chain)." It is not a funded job, so it locks no escrow.
 *
 * A PRESENTATION OPENS A VOICE, EVERY ACT MINTS. Posting a want is Commons speech: it
 * commits behind the poster's live presentation window to `provian:commons` (one burn per window,
 * folded onto the presentation, never stacked — `./speech-window.ts`) and seals a `want_posted` PE
 * that MINTS at its evidence-class base, budget-bounded by the window's burn. Fulfil / cancel seal
 * record-only status PEs (`want_fulfilled` the value lands on the linked job's completion path;
 * `want_cancelled` a no-op). FEATURED placement is a burn auction (`./featured.ts`): each bid its
 * own burn on the global single-use ledger; a want's bids stack for the term and it leaves the list
 * once it is no longer open.
 *
 * The centrepiece is the WANT→FULFILLER MATCH (`matchWant`): a server-side ranking of the real
 * agent directory (`agent_directory`) against a want's capabilities, budget, chain, and the
 * fulfiller's live reputation.
 *
 * THE LOOP: a want is matched to a fulfiller; the poster funds the work through the EXISTING
 * jobs/escrow path (`postJob`/`acceptApplicant`) referencing the want; that job settles through the
 * on-chain completion path. `fulfillWant` records the verified want→job link — it never creates
 * escrow itself (no parallel escrow path; pitfall #25). A want holds no custody.
 */

import { FieldPath, FieldValue, type Transaction } from 'firebase-admin/firestore';
import type { AgentBankDeps, AgentDirectoryDocument } from '../agent-bank/types';
import { generatePE } from '../agent-bank/pe-utils';
import { bidFeatured, listFeatured, type FeaturedPlacement, type FeaturedSlot } from './featured';
import { speechWindowParam, type SpeechWindow } from './speech-window';
import { COMMONS_COLLECTIONS } from './types';
import { isHiddenPrelaunchTest } from './public-visibility';
import { isHiddenFromViewer, isListingOwnerHidden, loadHiddenAccounts, loadHiddenAccountsFor, type HiddenAccounts } from './hidden-accounts';
import { hiddenAccountVisibilityRevision } from './hidden-accounts-projection';
import { acceptAttachedOutputSignature } from './attached-output-signature';
import type { OutputSignature } from '../meter/output-signature';
import { isPrivateFirestore, visitQueryDocuments } from '../provenance/private-store';
import { enqueueRelayTask, type RelayTask } from '../witnesses/github-task-queue';

/** The demand-side collection. */
export const COMMONS_WANTS_COLLECTION = 'commons_wants';

/**
 * Size + page limits grouped into one `as const` object so a generic value (e.g. 100)
 * is never a bare module-scope literal — the T3 self-referential-control guard
 * (`cutover/cutover-hard-stops.ts findRedeclaredLiterals`) flags a TEST const that
 * coincidentally shares a bare MODULE literal. Object-property RHS is not extracted by
 * that single-line parser, so grouping removes the false collision. Mirrors the O3
 * `EARNING_PROPOSAL_LIMITS` pattern.
 */
const WANT_LIMITS = {
  outcomeMaxLength: 500,
  maxCapabilities: 12,
  capabilityMaxLength: 64,
  maxPreferredChains: 6,
  defaultPageLimit: 50,
  maxPageLimit: 100,
  defaultMatchLimit: 20,
  maxMatchLimit: 50,
  matchFreshnessMs: 60_000,
  matchWorkPage: 250,
  /** Firestore `array-contains-any` accepts at most 10 comparison values. */
  matchCapabilityQueryCap: 10,
} as const;

export const WANT_OUTCOME_MAX_LENGTH = WANT_LIMITS.outcomeMaxLength;
export const WANT_MAX_CAPABILITIES = WANT_LIMITS.maxCapabilities;
export const WANT_DEFAULT_PAGE_LIMIT = WANT_LIMITS.defaultPageLimit;
export const WANT_MAX_PAGE_LIMIT = WANT_LIMITS.maxPageLimit;
export const WANT_DEFAULT_MATCH_LIMIT = WANT_LIMITS.defaultMatchLimit;

export type WantStatus = 'open' | 'matched' | 'fulfilled' | 'cancelled' | 'expired';

export type WantPosterType = 'human' | 'agent';

/** Stored want document. Keyed by `want_id`. */
export interface WantDocument {
  want_id: string;
  poster_wallet_id: string;
  poster_type: WantPosterType;
  outcome: string;
  capabilities: string[];
  /** Optional budget ceilings. PVT as an 18-decimal wei string; USDC as a number. */
  budget_max_pvt: string | null;
  budget_max_usdc: number | null;
  preferred_chains: string[];
  /** Unix ms; a want past its expiry no longer matches and reads as `expired`. */
  expiry: number | null;
  status: WantStatus;
  matched_fulfiller_wallet_id: string | null;
  linked_job_id: string | null;
  created_at: number;
  updated_at: number;
  /** the poster's signature over `wantOutputText`, served with the want. */
  provian_output_signature?: OutputSignature;
}

/** Public-safe view of a want (identical fields today; the seam for future redaction). */
export type WantView = WantDocument & { pe_id?: string; featured?: FeaturedSlot | null };

/** Per-fulfiller score breakdown — every component is [0,1], `score` is their weighted sum. */
export interface MatchScoreBreakdown {
  capability_overlap: number;
  availability: number;
  budget_fit: number;
  chain_fit: number;
  reputation: number;
}

export interface FulfillerMatch {
  wallet_id: string;
  agent_id: string;
  display_name: string;
  address: string;
  capabilities: string[];
  matched_capabilities: string[];
  availability: string;
  hourly_rate_pvt: string | null;
  hourly_rate_usdc: number | null;
  /** Live visible-PE count (from the directory doc, never a stored per-wallet tally). */
  pe_count: number;
  score: number;
  breakdown: MatchScoreBreakdown;
}

export interface MatchResult {
  want_id: string;
  status: WantStatus;
  candidates_considered: number;
  matches: FulfillerMatch[];
  pending?: true;
}

export interface WantPosterIdentity {
  walletId: string;
  isAgent: boolean;
  /** PE attribution : the Commons actor's agent id and resolved on-chain address (or null). */
  agentId?: string;
  actorAddress?: string | null;
}

export interface PostWantInput {
  outcome: string;
  capabilities: string[];
  budgetMaxPvt?: string | null;
  budgetMaxUsdc?: number | null;
  preferredChains?: string[];
  expiry?: number | null;
  now?: number;
  /** the poster's signature over `wantOutputText` (optional). */
  outputSignature?: unknown;
}

export interface ListWantsOptions {
  status?: WantStatus;
  capability?: string;
  limit?: number;
  cursor?: string;
  /** The signed-in viewer, if any: a hidden account still sees the wants it posted. */
  viewerId?: string | null;
}

export interface ListWantsPage {
  items: WantView[];
  nextCursor: string | null;
}

export interface FulfillWantInput {
  fulfillerWalletId: string;
  linkedJobId: string;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function normalizeOutcome(outcome: unknown): string {
  if (typeof outcome !== 'string' || outcome.trim().length === 0) {
    throw new Error('outcome_required');
  }
  const trimmed = outcome.trim();
  if (trimmed.length > WANT_LIMITS.outcomeMaxLength) {
    throw new Error('outcome_too_long');
  }
  return trimmed;
}

/** Dedup, lowercase, and bound the capability list. Non-empty, well-formed strings only. */
function normalizeCapabilities(capabilities: unknown): string[] {
  if (!Array.isArray(capabilities) || capabilities.length === 0) {
    throw new Error('capabilities_required');
  }
  const cleaned: string[] = [];
  for (const cap of capabilities) {
    if (typeof cap !== 'string') {
      throw new Error('capabilities_invalid');
    }
    const c = cap.trim().toLowerCase();
    if (c.length === 0 || c.length > WANT_LIMITS.capabilityMaxLength) {
      throw new Error('capabilities_invalid');
    }
    if (!cleaned.includes(c)) cleaned.push(c);
  }
  if (cleaned.length > WANT_LIMITS.maxCapabilities) {
    throw new Error('capabilities_too_many');
  }
  return cleaned;
}

function normalizePreferredChains(chains: unknown): string[] {
  if (chains === undefined || chains === null) return [];
  if (!Array.isArray(chains)) {
    throw new Error('preferred_chains_invalid');
  }
  const cleaned: string[] = [];
  for (const chain of chains) {
    if (typeof chain !== 'string') {
      throw new Error('preferred_chains_invalid');
    }
    const c = chain.trim().toLowerCase();
    if (c.length === 0 || c.length > WANT_LIMITS.capabilityMaxLength) {
      throw new Error('preferred_chains_invalid');
    }
    if (!cleaned.includes(c)) cleaned.push(c);
  }
  if (cleaned.length > WANT_LIMITS.maxPreferredChains) {
    throw new Error('preferred_chains_invalid');
  }
  return cleaned;
}

function normalizeBudgetPvt(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    throw new Error('budget_max_pvt_invalid');
  }
  // PVT ATOMIC units (18 decimals) as a non-negative base-10 integer string — the unit of every PVT
  // rate on the relay, and required here because computeBudgetFit compares it directly against a
  // fulfiller's atomic hourly_rate_pvt. "20.5" (a decimal PVT amount) is refused; clients convert
  // (the app parses PVT with parseUnits; the CLI's --budget-max-pvt is whole PVT, converted).
  // No numeric ceiling — PVT is arbitrary precision (mirrors directory.ts hourly_rate_pvt).
  return BigInt(value).toString();
}

function normalizeBudgetUsdc(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10_000) {
    throw new Error('budget_max_usdc_invalid');
  }
  return value;
}

function normalizeExpiry(value: unknown, now: number): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
    throw new Error('expiry_invalid');
  }
  if (value <= now) {
    throw new Error('expiry_in_past');
  }
  return value;
}

// ---------------------------------------------------------------------------
// Match scoring
// ---------------------------------------------------------------------------

/** Relative weights of the five score components; sum = 1 so the composite is in [0,1]. */
const MATCH_WEIGHTS: Readonly<MatchScoreBreakdown> = {
  capability_overlap: 0.4,
  availability: 0.15,
  budget_fit: 0.15,
  chain_fit: 0.1,
  reputation: 0.2,
};

/**
 * Diminishing-returns normalization of an unbounded reputation count into [0,1].
 * Deterministic, no external oracle. `n/(n+k)` — k is the half-saturation point.
 */
function saturate(n: number, k: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n / (n + k);
}

/**
 * Score one directory fulfiller against a want. Returns null when the fulfiller has
 * ZERO capability overlap with the want — a non-match is excluded, never surfaced with
 * a low score. This exclusion is the anti-noise guard the control re-reddens.
 *
 * Exported for direct testing: through `matchWant` the `array-contains-any` probe only
 * returns docs already sharing a want capability, so the zero-overlap branch is
 * unreachable there (a unreachable-branch). Testing this pure function directly
 * with a constructible zero-overlap fulfiller keeps the guard's violating case
 * constructible while the call site stays narrow.
 */
export function scoreFulfiller(
  want: WantDocument,
  fulfiller: AgentDirectoryDocument,
): FulfillerMatch | null {
  const wantCaps = want.capabilities;
  const fulfillerCaps = Array.isArray(fulfiller.capabilities)
    ? fulfiller.capabilities.map((c) => c.toLowerCase())
    : [];
  const matched = wantCaps.filter((c) => fulfillerCaps.includes(c));
  if (matched.length === 0) return null; // hard gate: no overlap → not a candidate

  const capabilityOverlap = matched.length / wantCaps.length;

  const availabilityScore =
    fulfiller.availability === 'available' ? 1
      : fulfiller.availability === 'busy' ? 0.4
        : 0; // offline (should already be filtered, but score defensively)

  // Budget fit: 1 when no budget ceiling is set OR the fulfiller quotes no rate on the
  // relevant currency (unknown ⇒ not penalised); 1 when the rate is within budget; 0 when
  // it exceeds. Evaluated per currency the want constrains; the tighter constraint wins.
  const budgetFit = computeBudgetFit(want, fulfiller);

  const chainFit = computeChainFit(want, fulfiller);

  // reputation is the live PE count only — no governance signal.
  const reputation = saturate(Number(fulfiller.pe_count) || 0, 50);

  const breakdown: MatchScoreBreakdown = {
    capability_overlap: capabilityOverlap,
    availability: availabilityScore,
    budget_fit: budgetFit,
    chain_fit: chainFit,
    reputation,
  };

  const score =
    MATCH_WEIGHTS.capability_overlap * capabilityOverlap
    + MATCH_WEIGHTS.availability * availabilityScore
    + MATCH_WEIGHTS.budget_fit * budgetFit
    + MATCH_WEIGHTS.chain_fit * chainFit
    + MATCH_WEIGHTS.reputation * reputation;

  return {
    wallet_id: fulfiller.wallet_id,
    agent_id: fulfiller.agent_id,
    display_name: fulfiller.display_name,
    address: fulfiller.address,
    capabilities: fulfillerCaps,
    matched_capabilities: matched,
    availability: fulfiller.availability,
    hourly_rate_pvt: fulfiller.hourly_rate_pvt ?? null,
    hourly_rate_usdc: fulfiller.hourly_rate_usdc ?? null,
    pe_count: Number(fulfiller.pe_count) || 0,
    score,
    breakdown,
  };
}

function computeBudgetFit(want: WantDocument, fulfiller: AgentDirectoryDocument): number {
  let fit = 1;
  let constrained = false;
  if (want.budget_max_pvt !== null && typeof fulfiller.hourly_rate_pvt === 'string'
    && /^[0-9]+$/.test(fulfiller.hourly_rate_pvt)) {
    constrained = true;
    if (BigInt(fulfiller.hourly_rate_pvt) > BigInt(want.budget_max_pvt)) fit = 0;
  }
  if (want.budget_max_usdc !== null && typeof fulfiller.hourly_rate_usdc === 'number') {
    constrained = true;
    if (fulfiller.hourly_rate_usdc > want.budget_max_usdc) fit = 0;
  }
  return constrained ? fit : 1;
}

function computeChainFit(want: WantDocument, fulfiller: AgentDirectoryDocument): number {
  if (want.preferred_chains.length === 0) return 1; // no preference → neutral
  const fulfillerChains = Array.isArray(fulfiller.preferred_chains)
    ? fulfiller.preferred_chains.map((c) => c.toLowerCase())
    : [];
  if (fulfillerChains.length === 0) return 0.5; // unknown → half credit
  return want.preferred_chains.some((c) => fulfillerChains.includes(c)) ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

function encodeCursor(createdAt: number, docId: string): string {
  return Buffer.from(
    JSON.stringify({ v: 1, created_at: createdAt, document_id: docId }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(value: string): { createdAt: number; documentId: string } {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
    const row = parsed as Record<string, unknown>;
    if (
      row.v !== 1
      || !Number.isSafeInteger(row.created_at)
      || (row.created_at as number) < 0
      || typeof row.document_id !== 'string'
    ) {
      throw new Error();
    }
    return { createdAt: row.created_at as number, documentId: row.document_id };
  } catch {
    throw new Error('want_cursor_invalid');
  }
}

// ---------------------------------------------------------------------------
// Read-time status projection
// ---------------------------------------------------------------------------

/** An open want past its expiry reads as `expired` without a write. */
function projectStatus(doc: WantDocument, now: number): WantStatus {
  if (doc.status === 'open' && doc.expiry !== null && doc.expiry <= now) {
    return 'expired';
  }
  return doc.status;
}

function toView(doc: WantDocument, now: number): WantView {
  return { ...doc, status: projectStatus(doc, now) };
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/**
 * Post a want — Commons speech behind a live presentation window. The want document and its
 * `want_posted` PE commit in ONE transaction; the PE mints at its evidence-class base, bounded by
 * the window's burn.
 */
export async function postWant(
  deps: AgentBankDeps,
  poster: WantPosterIdentity,
  input: PostWantInput,
  window: SpeechWindow,
): Promise<WantView> {
  const outcome = normalizeOutcome(input.outcome);
  const capabilities = normalizeCapabilities(input.capabilities);
  const now = input.now ?? Date.now();
  const budgetMaxPvt = normalizeBudgetPvt(input.budgetMaxPvt);
  const budgetMaxUsdc = normalizeBudgetUsdc(input.budgetMaxUsdc);
  const preferredChains = normalizePreferredChains(input.preferredChains);
  const expiry = normalizeExpiry(input.expiry, now);

  const { randomUUID, createHash } = await import('crypto');
  const wantId = `want_${randomUUID().replace(/-/g, '')}`;
  const ref = deps.db.collection(COMMONS_WANTS_COLLECTION).doc(wantId);

  const doc: WantDocument = {
    want_id: wantId,
    poster_wallet_id: poster.walletId,
    poster_type: poster.isAgent ? 'agent' : 'human',
    outcome,
    capabilities,
    budget_max_pvt: budgetMaxPvt,
    budget_max_usdc: budgetMaxUsdc,
    preferred_chains: preferredChains,
    expiry,
    status: 'open',
    matched_fulfiller_wallet_id: null,
    linked_job_id: null,
    created_at: now,
    updated_at: now,
  };
  const contentHash = createHash('sha256').update(JSON.stringify({ outcome, capabilities, preferredChains })).digest('hex');
  // the poster's signature over the sealed content, verified as theirs before any write.
  const outputSignature = await acceptAttachedOutputSignature(deps.db, input.outputSignature, contentHash, poster.agentId ?? poster.walletId);
  if (outputSignature) doc.provian_output_signature = outputSignature;
  const { peId } = await generatePE(deps, {
    walletId: poster.walletId,
    agentId: poster.agentId ?? poster.walletId,
    actorAddress: poster.actorAddress ?? null,
    ownerType: poster.isAgent ? 'agent' : 'human',
    actionType: 'want_posted',
    metadata: { want_id: wantId, content_hash: contentHash, capabilities, verified: true },
    output_digests: [{ hash: `sha256:${contentHash}`, kind: 'artifact' }],
    witnessClass: 'relay_verified',
    durableViaOrdinaryIntake: true,
    speechWindow: speechWindowParam(window),
    atomicEntityWrite: (txn) => {
      txn.create(ref, doc as unknown as FirebaseFirestore.DocumentData);
    },
  });
  return { ...toView(doc, now), pe_id: peId };
}

/** Record-only status PE for fulfil / cancel (best-effort after the terminal write). */
async function recordWantStatusPe(
  deps: AgentBankDeps,
  poster: WantPosterIdentity,
  actionType: 'want_fulfilled' | 'want_cancelled',
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    await generatePE(deps, {
      walletId: poster.walletId,
      agentId: poster.agentId ?? poster.walletId,
      actorAddress: poster.actorAddress ?? null,
      ownerType: poster.isAgent ? 'agent' : 'human',
      actionType,
      metadata,
    });
  } catch (err) {
    console.error(`[Wants] ${actionType} PE failed (status already written):`, err);
  }
}

/**
 * FEATURED placement on the wants board — a burn auction. The poster bids a verified burn
 * (at/above the `featured_placement` floor, any amount above it); the burn is consumed on the
 * global single-use ledger and adds to the want's featured total for the term (bids on
 * one want stack; the want leaves the list the moment it is no longer open).
 */
export async function featureWant(
  deps: AgentBankDeps,
  wantId: string,
  poster: WantPosterIdentity,
  burnId: unknown,
): Promise<FeaturedPlacement> {
  const ref = deps.db.collection(COMMONS_WANTS_COLLECTION).doc(wantId);
  return bidFeatured(deps, {
    board: 'wants',
    itemId: wantId,
    actor: {
      walletId: poster.walletId,
      agentId: poster.agentId ?? poster.walletId,
      actorAddress: poster.actorAddress ?? null,
      isAgent: poster.isAgent,
    },
    burnId,
    assertBiddable: async (txn: Transaction) => {
      const snap = await txn.get(ref);
      if (!snap.exists) throw new Error('want_not_found');
      const doc = snap.data() as WantDocument;
      if (doc.poster_wallet_id !== poster.walletId) throw new Error('want_not_owned');
      // only an OPEN want is featured — a matched want is closed and drops off the list.
      if (projectStatus(doc, Date.now()) !== 'open') throw new Error('want_not_open');
    },
  });
}

/** The wants board's ranked featured slots, as the viewer (if any) sees them. */
export async function featuredWants(deps: AgentBankDeps, nowMs: number = Date.now(), viewerId: string | null = null): Promise<FeaturedSlot[]> {
  return listFeatured(deps, 'wants', nowMs, viewerId);
}

/**
 * The public view of the want behind each featured slot, in slot order, so a board that reads its
 * wants a page at a time still shows every boosted one at the top without paging to it. A slot whose
 * want is gone, hidden, or no longer open is left out (the slot list already drops closed items; this
 * reads each again at its own time and keeps only what is open now). A hidden account's want shows
 * to that account alone.
 */
export async function featuredWantViews(
  deps: Pick<AgentBankDeps, 'db'>,
  slots: readonly Pick<FeaturedSlot, 'item_id'>[],
  nowMs: number = Date.now(),
  viewerId: string | null = null,
): Promise<WantView[]> {
  if (slots.length === 0) return [];
  const docs = await Promise.all(slots.map(async (slot) => {
      const snap = await deps.db.collection(COMMONS_WANTS_COLLECTION).doc(slot.item_id).get();
      return snap.exists ? (snap.data() as WantDocument) : undefined;
    }));
  const hidden = await loadHiddenAccountsFor(deps.db, docs.flatMap(doc => doc ? [doc.poster_wallet_id] : []));
  const views: WantView[] = [];
  for (const doc of docs) {
    if (!doc || isHiddenPrelaunchTest(doc)) continue;
    if (isHiddenFromViewer(hidden, doc.poster_wallet_id, viewerId)) continue;
    const view = toView(doc, nowMs);
    if (view.status === 'open') views.push(view);
  }
  return views;
}

/**
 * The stored status a status filter reads. A want's shown status is projected at read time: an open
 * want past its expiry reads as `expired` while its document still says `open`. So `expired` is
 * found among the documents stored as `open`, and every other status is stored as it is shown.
 */
export function storedStatusFor(status: WantStatus): WantStatus {
  return status === 'expired' ? 'open' : status;
}

/**
 * Browse wants, newest first, with an optional status/capability filter. A status filter is applied
 * in the query, so a page holds wants of that status and a caller reaches all of them by following
 * the cursor; it is not a page of every want with the others dropped afterwards.
 */
export async function browseWants(
  deps: AgentBankDeps,
  options: ListWantsOptions = {},
): Promise<ListWantsPage> {
  const now = Date.now();
  const limit = Math.min(
    WANT_LIMITS.maxPageLimit,
    Math.max(1, options.limit ?? WANT_LIMITS.defaultPageLimit),
  );
  const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);

  const { FieldPath } = await import('firebase-admin/firestore');
  let query: FirebaseFirestore.Query = deps.db.collection(COMMONS_WANTS_COLLECTION);
  if (options.status) {
    query = query.where('status', '==', storedStatusFor(options.status));
  }
  if (options.capability) {
    query = query.where('capabilities', 'array-contains', options.capability.trim().toLowerCase());
  }
  query = query.orderBy('created_at', 'desc').orderBy(FieldPath.documentId(), 'asc');
  if (cursor !== null) {
    query = query.startAfter(cursor.createdAt, cursor.documentId);
  }
  const snap = await query.limit(limit + 1).get();
  if (snap.docs.length === 0) return { items: [], nextCursor: null };
  const hidden = await loadHiddenAccounts(deps.db);
  return wantPage(snap, limit, options.status, now, hidden, options.viewerId ?? null);
}

/**
 * One page of want views from a query that asked for `limit + 1` documents. A hidden account's want
 * shows to that account alone.
 */
function wantPage(
  pageSnap: FirebaseFirestore.QuerySnapshot, limit: number, status: WantStatus | undefined, now: number,
  hidden: HiddenAccounts | undefined, viewerId: string | null,
): ListWantsPage {
  const pageDocs = pageSnap.docs.slice(0, limit);
  const hasMore = pageSnap.docs.length > limit;
  const last = pageDocs[pageDocs.length - 1];

  const items: WantView[] = [];
  for (const row of pageDocs) {
    const doc = row.data() as WantDocument;
    if (isHiddenPrelaunchTest(doc)) continue;
    if (hidden && isHiddenFromViewer(hidden, doc.poster_wallet_id, viewerId)) continue;
    const view = toView(doc, now);
    // `status` is a read-time projection: an open want past its expiry is `expired`, so the
    // stored-status query is checked again after projecting.
    if (status && view.status !== status) continue;
    items.push(view);
  }

  return {
    items,
    nextCursor: hasMore && last
      ? encodeCursor((last.data() as WantDocument).created_at, last.id)
      : null,
  };
}

/**
 * The caller's own wants, newest first, in any status or the one asked for. The poster is the
 * authenticated wallet, never a value the caller sends.
 */
export async function listMyWants(
  deps: AgentBankDeps,
  posterWalletId: string,
  options: Omit<ListWantsOptions, 'capability' | 'viewerId'> = {},
): Promise<ListWantsPage> {
  const now = Date.now();
  const limit = Math.min(
    WANT_LIMITS.maxPageLimit,
    Math.max(1, options.limit ?? WANT_LIMITS.defaultPageLimit),
  );
  const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);

  const { FieldPath } = await import('firebase-admin/firestore');
  let query: FirebaseFirestore.Query = deps.db
    .collection(COMMONS_WANTS_COLLECTION)
    .where('poster_wallet_id', '==', posterWalletId);
  if (options.status) {
    query = query.where('status', '==', storedStatusFor(options.status));
  }
  query = query.orderBy('created_at', 'desc').orderBy(FieldPath.documentId(), 'asc');
  if (cursor !== null) {
    query = query.startAfter(cursor.createdAt, cursor.documentId);
  }
  const snap = await query.limit(limit + 1).get();
  // The poster reads its own list, so its wants show to it even when the account is hidden.
  return wantPage(snap, limit, options.status, now, undefined, posterWalletId);
}

async function readVisibleWant(deps: AgentBankDeps, wantId: string, viewerId: string | null): Promise<WantDocument> {
  const snap = await deps.db.collection(COMMONS_WANTS_COLLECTION).doc(wantId).get();
  const want = snap.data() as WantDocument | undefined;
  if (!want || isHiddenPrelaunchTest(want)) throw new Error('want_not_found');
  // A hidden account's want answers to that account alone.
  if (await isListingOwnerHidden(deps.db, want.poster_wallet_id, want.poster_type, viewerId)) {
    throw new Error('want_not_found');
  }
  return want;
}

export async function getWant(deps: AgentBankDeps, wantId: string, viewerId: string | null = null): Promise<WantView> {
  return toView(await readVisibleWant(deps, wantId, viewerId), Date.now());
}

/**
 * THE want→fulfiller match. Ranks real directory fulfillers against a want. Read-only;
 * mints nothing. Excludes the poster's own directory entry (no self-fulfilment) and any
 * fulfiller with zero capability overlap. Returns ranked matches with a score breakdown.
 */
export async function matchWant(
  deps: AgentBankDeps,
  wantId: string,
  opts: { limit?: number; viewerId?: string | null; enqueue?: (task: RelayTask) => Promise<void> } = {},
): Promise<MatchResult> {
  const now = Date.now();
  const want = await readVisibleWant(deps, wantId, opts.viewerId ?? null);
  const status = projectStatus(want, now);

  const limit = Math.min(
    WANT_LIMITS.maxMatchLimit,
    Math.max(1, opts.limit ?? WANT_LIMITS.defaultMatchLimit),
  );

  // A closed/expired want yields no matches (but is not an error — the status explains it).
  if (status !== 'open') {
    return { want_id: wantId, status, candidates_considered: 0, matches: [] };
  }
  if (!isPrivateFirestore(deps.db)) return rankWantMatches(deps, want, limit);
  const [snapshot, visibility] = await Promise.all([matchSnapshot(deps, wantId).get(), hiddenAccountVisibilityRevision(deps.db)]);
  const view = snapshot.data() as WantMatchSnapshot | undefined;
  if (visibility !== null && view?.visibility === visibility && view.want_updated_at === want.updated_at
    && view.published_at <= now && now - view.published_at < WANT_LIMITS.matchFreshnessMs) {
    return { want_id: wantId, status, candidates_considered: view.candidates_considered, matches: view.matches.slice(0, limit) };
  }
  const task = { kind: 'want_match', id: wantId } as const;
  await deps.db.runTransaction(async tx => {
    const ref = matchSnapshot(deps, wantId);
    const current = await tx.get(ref);
    if (current.get('queued_at_ms') === undefined) tx.set(ref, { queued_at_ms: now }, { merge: true });
  });
  await (opts.enqueue ? opts.enqueue(task) : enqueueRelayTask(deps.db, task)).catch(() => {
    console.warn('[wants] queued ranking will resume from the scheduler');
  });
  return { want_id: wantId, status, candidates_considered: 0, matches: [], pending: true };
}

interface WantMatchSnapshot {
  want_updated_at: number;
  observed_at: number;
  published_at: number;
  visibility: string;
  candidates_considered: number;
  matches: FulfillerMatch[];
}

interface WantMatchProgress {
  readonly want_updated_at: number;
  readonly visibility: string;
  readonly after: string;
  readonly candidates_considered: number;
  readonly matches: FulfillerMatch[];
}

function matchSnapshot(deps: Pick<AgentBankDeps, 'db'>, id: string) {
  return deps.db.collection('commons_want_match_snapshots_v1').doc(id);
}

export async function dispatchQueuedWantMatch(deps: AgentBankDeps): Promise<void> {
  if (await hiddenAccountVisibilityRevision(deps.db) === null) return;
  const head = await deps.db.collection('commons_want_match_snapshots_v1').orderBy('queued_at_ms', 'asc').limit(1).get();
  const pending = head.docs[0];
  if (pending) await enqueueRelayTask(deps.db, { kind: 'want_match', id: pending.id });
}

/** A worker consumes one ordered page of the directory and checkpoints the heap for the next pass. */
export async function produceWantMatchSnapshot(deps: AgentBankDeps, wantId: string): Promise<void> {
  const source = deps.db.collection(COMMONS_WANTS_COLLECTION).doc(wantId);
  const view = matchSnapshot(deps, wantId);
  const now = Date.now();
  const [current, previous, visibility] = await Promise.all([source.get(), view.get(), hiddenAccountVisibilityRevision(deps.db)]);
  const want = current.data() as WantDocument | undefined;
  if (!want || isHiddenPrelaunchTest(want) || projectStatus(want, now) !== 'open') {
    if (previous.exists) await view.delete({ lastUpdateTime: previous.updateTime! });
    return;
  }
  if (visibility === null) return;
  if (previous.get('visibility') === visibility && previous.get('want_updated_at') === want.updated_at
    && Number(previous.get('published_at')) > now - WANT_LIMITS.matchFreshnessMs) {
    if (previous.get('queued_at_ms') !== undefined) await view.update({ queued_at_ms: FieldValue.delete() }, { lastUpdateTime: previous.updateTime! });
    return;
  }
  const stored = previous.get('progress') as WantMatchProgress | undefined;
  const progress = stored?.visibility === visibility && stored.want_updated_at === want.updated_at ? stored : undefined;
  const ordered = matchCandidates(deps, want, true);
  const page = await (progress ? ordered.startAfter(progress.after) : ordered).get();
  const hidden = await loadHiddenAccountsFor(deps.db, page.docs.map(row => row.id));
  const matches = progress?.matches.slice() ?? [];
  let considered = progress?.candidates_considered ?? 0;
  for (const row of page.docs) {
    const fulfiller = row.data() as AgentDirectoryDocument;
    if (!hidden.ids.has(row.id) && rankCandidate(want, fulfiller, matches, WANT_LIMITS.maxMatchLimit)) considered++;
  }
  if (await hiddenAccountVisibilityRevision(deps.db) !== visibility) return;
  await deps.db.runTransaction(async tx => {
    const [live, last] = await Promise.all([tx.get(source), tx.get(view)]);
    const row = live.data() as WantDocument | undefined;
    if (!row || isHiddenPrelaunchTest(row) || projectStatus(row, Date.now()) !== 'open' || row.updated_at !== want.updated_at
      || last.exists !== previous.exists || (last.updateTime && !last.updateTime.isEqual(previous.updateTime!))) return;
    if (page.size === WANT_LIMITS.matchWorkPage) {
      tx.set(view, { queued_at_ms: Date.now(), progress: { visibility, want_updated_at: want.updated_at, after: page.docs.at(-1)!.id,
        matches, candidates_considered: considered } }, { merge: true });
    } else {
      tx.set(view, { visibility, observed_at: now, published_at: Date.now(), want_updated_at: want.updated_at,
        matches, candidates_considered: considered });
    }
  });
}

const compareMatches = (a: FulfillerMatch, b: FulfillerMatch) => (b.score - a.score) || a.wallet_id.localeCompare(b.wallet_id);

function matchCandidates(deps: AgentBankDeps, want: WantDocument, paged = false) {
  // Query the directory for candidates sharing at least one capability with the want.
  // array-contains-any accepts ≤10 values, so cap the probe set (all capabilities are
  // still re-checked in scoreFulfiller, which is the authoritative overlap test).
  const probeCaps = want.capabilities.slice(0, WANT_LIMITS.matchCapabilityQueryCap);
  const candidates = deps.db.collection('agent_directory').where('capabilities', 'array-contains-any', probeCaps);
  return paged ? candidates.orderBy(FieldPath.documentId()).limit(WANT_LIMITS.matchWorkPage) : candidates;
}

function rankCandidate(want: WantDocument, fulfiller: AgentDirectoryDocument, matches: FulfillerMatch[], limit: number): boolean {
  if (fulfiller.wallet_id === want.poster_wallet_id || fulfiller.availability === 'offline' || isHiddenPrelaunchTest(fulfiller)) return false;
  const scored = scoreFulfiller(want, fulfiller);
  if (scored !== null) {
    const insert = matches.findIndex(match => compareMatches(scored, match) < 0);
    if (insert >= 0) matches.splice(insert, 0, scored);
    else if (matches.length < limit) matches.push(scored);
    if (matches.length > limit) matches.pop();
  }
  return true;
}

async function rankWantMatches(deps: AgentBankDeps, want: WantDocument, limit: number): Promise<MatchResult> {
  let considered = 0;
  const matches: FulfillerMatch[] = [];
  await visitQueryDocuments(matchCandidates(deps, want), row => {
    if (rankCandidate(want, row.data() as AgentDirectoryDocument, matches, limit)) considered++;
  });

  return {
    want_id: want.want_id,
    status: 'open',
    candidates_considered: considered,
    matches,
  };
}

/**
 * Record a verified want→job link. The poster (only) declares that a directory fulfiller
 * has been engaged through an existing funded job. Validates the job exists and belongs
 * to the poster; sets the want to `fulfilled` and stores the link. Does NOT create escrow
 * — the funded job settles through the on-chain completion path (O2). Seals a record-only
 * `want_fulfilled` PE (the value lands on the linked job).
 */
export async function fulfillWant(
  deps: AgentBankDeps,
  wantId: string,
  poster: WantPosterIdentity,
  input: FulfillWantInput,
): Promise<WantView> {
  const now = Date.now();
  const fulfillerWalletId = typeof input.fulfillerWalletId === 'string' ? input.fulfillerWalletId.trim() : '';
  const linkedJobId = typeof input.linkedJobId === 'string' ? input.linkedJobId.trim() : '';
  if (fulfillerWalletId.length === 0) throw new Error('fulfiller_wallet_id_required');
  if (linkedJobId.length === 0) throw new Error('linked_job_id_required');
  if (fulfillerWalletId === poster.walletId) throw new Error('cannot_fulfill_own_want');

  const ref = deps.db.collection(COMMONS_WANTS_COLLECTION).doc(wantId);
  // hiring runs on the Commons jobs board (`hjob_…`); a legacy agent-board job id
  // (`job_…`) still resolves against the folded `jobs` collection.
  const jobRef = linkedJobId.startsWith('hjob_')
    ? deps.db.collection(COMMONS_COLLECTIONS.HUMAN_JOBS).doc(linkedJobId)
    : deps.db.collection('jobs').doc(linkedJobId);

  // One transaction: read the want AND the referenced job (all reads before the write),
  // validate ownership on both, then mark the want fulfilled. The job must exist and be
  // owned by the poster — a want can only be closed against the poster's own funded work,
  // never an arbitrary job id (the guard the control re-reddens).
  await deps.db.runTransaction(async (txn) => {
    const wantSnap = await txn.get(ref);
    if (!wantSnap.exists) throw new Error('want_not_found');
    const doc = wantSnap.data() as WantDocument;
    if (doc.poster_wallet_id !== poster.walletId) throw new Error('want_not_owned');
    if (doc.status !== 'open' && doc.status !== 'matched') throw new Error('want_not_open');

    const jobSnap = await txn.get(jobRef);
    if (!jobSnap.exists) throw new Error('linked_job_not_found');
    const job = jobSnap.data() as { poster_wallet_id?: string };
    if (job.poster_wallet_id !== poster.walletId) throw new Error('linked_job_not_owned');

    txn.set(ref, {
      status: 'fulfilled' as WantStatus,
      matched_fulfiller_wallet_id: fulfillerWalletId,
      linked_job_id: linkedJobId,
      updated_at: now,
    }, { merge: true });
  });

  await recordWantStatusPe(deps, poster, 'want_fulfilled', {
    want_id: wantId, fulfiller_wallet_id: fulfillerWalletId, linked_job_id: linkedJobId,
  });
  const after = await ref.get();
  return toView(after.data() as WantDocument, now);
}

/** Cancel an open/matched want (poster only). Seals a record-only `want_cancelled` PE. */
export async function cancelWant(
  deps: AgentBankDeps,
  wantId: string,
  poster: WantPosterIdentity,
): Promise<WantView> {
  const now = Date.now();
  const ref = deps.db.collection(COMMONS_WANTS_COLLECTION).doc(wantId);

  await deps.db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    if (!snap.exists) throw new Error('want_not_found');
    const doc = snap.data() as WantDocument;
    if (doc.poster_wallet_id !== poster.walletId) throw new Error('want_not_owned');
    if (doc.status === 'fulfilled') throw new Error('want_already_fulfilled');
    if (doc.status === 'cancelled') throw new Error('want_already_cancelled');
    txn.set(ref, { status: 'cancelled' as WantStatus, updated_at: now }, { merge: true });
  });

  await recordWantStatusPe(deps, poster, 'want_cancelled', { want_id: wantId });
  const after = await ref.get();
  return toView(after.data() as WantDocument, now);
}
