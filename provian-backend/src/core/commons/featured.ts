/**
 * FEATURED PLACEMENT — a burn auction with deterministic ranking and closure.
 *
 * Featured placement on the wants board and on the Commons jobs board is a scarce good like a name
 * claim: every bid is its OWN burn on the global single-use ledger (`burn_consumptions/{burn_id}`,
 * product `featured_placement`, floor 15 PVT — the name-claim / filing-fee family, no ceiling). The
 * bid amount is the burn's verified on-chain amount; each bid is live for a term
 * ({@link FEATURED_TERM_MS}, the handshake window). Filing the item itself is covered by the speech
 * window; a bid is the only extra burn.
 *
 * * - ONE ITEM, ONE SLOT, BURNS STACK. An item appears once in {@link listFeatured}; its rank is the
 * SUM of every unexpired bid on it. More bids on the same item are allowed — each burns in full
 * and adds to the total. Ties go to the earlier first (live) bid.
 * - PLACEMENT ENDS WHEN THE ITEM CLOSES. Only an OPEN item is featured: a cancelled / matched /
 * fulfilled / expired want, or a job that is no longer open (filled, completed, cancelled,
 * refunded, disputed), drops out of the list at once — read at list time from the item itself,
 * so no close path can forget it — and a closed item cannot be bid on. Nothing refunds; the burn
 * stays burned.
 *
 * The bid seals a `commons_featured_placement` PE (record_only: a PVT-cost event mints nothing)
 * in the SAME transaction that consumes the burn and creates the placement (mirrors
 * `name-registry.ts::claimName` all reads before any write, `create()` for uniqueness, the
 * consumption marker co-created).
 */

import { randomUUID } from 'node:crypto';
import { Timestamp, type Transaction, type Firestore } from 'firebase-admin/firestore';
import { generatePE } from '../agent-bank/pe-utils';
import { ValidationError, NotFoundError, ForbiddenError } from '../agent-bank/errors';
import type { AgentBankDeps } from '../agent-bank/types';
import {
  BURN_CONSUMPTIONS_COLLECTION,
  PVT_BURN_RECORDS_COLLECTION,
  BurnConsumptionError,
  BURN_ALREADY_CONSUMED,
  assertBurnRowUsable,
  buildBurnConsumptionMarker,
  isBurnId,
  parseAmountAtomic,
  resolveBurnFloorAtomic,
} from './burn-consumption';
import { RAIL_HANDSHAKE_WINDOW_MS } from '../rail/handshake';
import { resolveSpeechCommitter } from './speech-window';
import { COMMONS_COLLECTIONS } from './types';
import { isHiddenPrelaunchTest } from './public-visibility';
import { computeHiddenAccounts, isHiddenFromViewer, loadHiddenAccounts, loadHiddenAccountsFor, readDocsById } from './hidden-accounts';
import { hiddenAccountVisibilityRevision } from './hidden-accounts-projection';
import { isPrivateFirestore } from '../provenance/private-store';
import { enqueueRelayTask } from '../witnesses/github-task-queue';

export type FeaturedBoard = 'wants' | 'jobs' | 'human_jobs';
export const FEATURED_BOARDS: readonly FeaturedBoard[] = Object.freeze(['wants', 'jobs', 'human_jobs']);

/** A featured term: the handshake window (the existing 7-day literal), never renewed in place. */
export const FEATURED_TERM_MS = RAIL_HANDSHAKE_WINDOW_MS;

/** The wants collection (`wants.ts::COMMONS_WANTS_COLLECTION`; not imported — wants.ts imports this module). */
const WANTS_COLLECTION = 'commons_wants';

/**
 * where each board's items live and when one is OPEN (featurable). The ONE predicate both
 * the bid (inside its transaction) and the list read. Anything but an open item — including a
 * missing item or an unreadable status — is closed (Unknown = block).
 */
export const FEATURED_BOARD_ITEMS: Readonly<Record<FeaturedBoard, { collection: string; isOpen: (item: Record<string, unknown>, nowMs: number) => boolean }>> = Object.freeze({
  // A want is open until matched / fulfilled / cancelled, or past its expiry (`wants.ts::projectStatus`).
  wants: {
    collection: WANTS_COLLECTION,
    isOpen: (w, nowMs) => w.status === 'open' && !(typeof w.expiry === 'number' && w.expiry <= nowMs),
  },
  // The folded agent-only board (legacy placements only; its feature route answers 410).
  jobs: { collection: 'jobs', isOpen: (j) => j.status === 'open' },
  // The Commons jobs board: open until accepted (in_progress) or otherwise closed.
  human_jobs: { collection: COMMONS_COLLECTIONS.HUMAN_JOBS, isOpen: (j) => j.status === 'open' },
});

/** Is this board item open (featurable) right now? */
export function isFeaturedItemOpen(board: FeaturedBoard, item: Record<string, unknown> | undefined, nowMs: number): boolean {
  return item !== undefined && FEATURED_BOARD_ITEMS[board].isOpen(item, nowMs);
}

/** The refusal a bid on a closed item gets (checked inside the bid transaction, before any write). */
export const FEATURED_ITEM_NOT_OPEN = 'Only an open item can be featured';

export interface FeaturedPlacement {
  burn_id: string;
  board: FeaturedBoard;
  item_id: string;
  /** The bidder's Commons wallet id (agent wallet id / human user id). */
  wallet_id: string;
  /** The bid: the burn's verified on-chain amount, atomic units (decimal string). */
  amount_atomic: string;
  featured_from: number;
  featured_until: number;
  pe_id: string;
  created_at: number;
}

/** One item's featured slot: every live bid on it, stacked. */
export interface FeaturedSlot {
  rank: number;
  item_id: string;
  /** The poster (only the poster can bid). */
  wallet_id: string;
  /** The rank key: the SUM of every unexpired bid on the item, atomic units (decimal string). */
  amount_atomic: string;
  /** When the LAST live bid lapses (the item stays featured until then, while it is open). */
  featured_until: number;
  /** The first live bid's burn (kept for existing readers). */
  burn_id: string;
  /** First page of live burns in bid order. The count and amount cover all live bids. */
  burn_ids: string[];
  bid_count: number;
  /** The first live bid's time — the tie-break. */
  first_bid_at: number;
}

export interface BidFeaturedInput {
  board: FeaturedBoard;
  itemId: string;
  actor: { walletId: string; agentId: string; actorAddress: string | null; isAgent: boolean };
  burnId: unknown;
  /**
   * The board's own check, run INSIDE the bid transaction before any write: the item exists and
   * belongs to the bidder. Throw a `ValidationError` / `NotFoundError` / `ForbiddenError` to
   * refuse. Openness is checked HERE by `bidFeatured` itself, with the same predicate the
   * list reads, so no board can admit a bid its list would never show.
   */
  assertBiddable: (txn: Transaction) => Promise<void>;
  nowMs?: number;
}

/**
 * Place a featured bid: consume the burn, create the placement, seal the record-only PE. A second
 * bid on the same item is its own burn and stacks onto the item's total.
 */
export async function bidFeatured(deps: AgentBankDeps, input: BidFeaturedInput): Promise<FeaturedPlacement> {
  if (!FEATURED_BOARDS.includes(input.board)) throw new ValidationError('unknown board');
  if (!input.itemId) throw new ValidationError('item id is required');
  if (!isBurnId(input.burnId)) throw new ValidationError('burn_id must be a 64-hex burn id');
  const burnId = input.burnId;
  const now = input.nowMs ?? Date.now();

  const [minBurn, committer] = await Promise.all([
    resolveBurnFloorAtomic(deps.db, 'featured_placement'),
    resolveSpeechCommitter(deps.db, input.actor),
  ]);
  if (!committer.presenterWalletId) throw new ForbiddenError('No first-party wallet to bid from');

  const burnRef = deps.db.collection(PVT_BURN_RECORDS_COLLECTION).doc(burnId);
  const consumptionRef = deps.db.collection(BURN_CONSUMPTIONS_COLLECTION).doc(burnId);
  const placementRef = deps.db.collection(COMMONS_COLLECTIONS.FEATURED_PLACEMENTS).doc(burnId);
  const itemRef = deps.db.collection(FEATURED_BOARD_ITEMS[input.board].collection).doc(input.itemId);
  const ref = `${input.board}:${input.itemId}`;
  let amountAtomic = '0';

  const buildPlacement = (peId: string): FeaturedPlacement => ({
    burn_id: burnId,
    board: input.board,
    item_id: input.itemId,
    wallet_id: input.actor.walletId,
    amount_atomic: amountAtomic,
    featured_from: now,
    featured_until: now + FEATURED_TERM_MS,
    pe_id: peId,
    created_at: now,
  });

  let peId: string;
  try {
    ({ peId } = await generatePE(deps, {
      walletId: input.actor.walletId,
      agentId: input.actor.agentId,
      actorAddress: input.actor.actorAddress,
      ownerType: input.actor.isAgent ? 'agent' : 'human',
      actionType: 'commons_featured_placement',
      metadata: { board: input.board, item_id: input.itemId, burn_id: burnId, verified: true },
      witnessClass: 'relay_verified',
      atomicEntityPrecondition: async (txn) => {
        await input.assertBiddable(txn);
        const [itemSnap, burnSnap, consumptionSnap, placementSnap] = await Promise.all([
          txn.get(itemRef), txn.get(burnRef), txn.get(consumptionRef), txn.get(placementRef),
        ]);
        const item = itemSnap.exists ? (itemSnap.data() as Record<string, unknown>) : undefined;
        if (!item) throw new NotFoundError('item not found');
        if (isHiddenPrelaunchTest(item)) throw new NotFoundError('item not found');
        if (!isFeaturedItemOpen(input.board, item, now)) throw new ValidationError(FEATURED_ITEM_NOT_OPEN);
        const burn = burnSnap.exists ? (burnSnap.data() as Record<string, unknown>) : undefined;
        assertBurnRowUsable(burn, committer.presenterWalletId, minBurn);
        if (consumptionSnap.exists || placementSnap.exists) throw new BurnConsumptionError(409, BURN_ALREADY_CONSUMED);
        amountAtomic = parseAmountAtomic(burn!.amount_atomic).toString();
      },
      atomicEntityWrite: (txn, generatedPeId) => {
        txn.create(placementRef, buildPlacement(generatedPeId));
        txn.create(
          consumptionRef,
          buildBurnConsumptionMarker({ burnId, product: 'featured_placement', walletId: committer.presenterWalletId, ref, nowMs: now }),
        );
      },
    }));
  } catch (err) {
    if (err instanceof BurnConsumptionError) {
      if (err.status === 404) throw new NotFoundError(err.message);
      if (err.status === 403) throw new ForbiddenError(err.message);
      throw new ValidationError(err.message);
    }
    if ((err as { code?: number }).code === 6) throw new ValidationError(BURN_ALREADY_CONSUMED);
    throw err;
  }
  return buildPlacement(peId);
}

/** Every board item names its poster here (wants, the legacy jobs board and the Commons jobs board). */
const ITEM_OWNER_FIELD = 'poster_wallet_id';
const FEATURED_READ = { pageSize: 50, burnIds: 50, refreshMs: 60_000, freshnessMs: 6 * 60_000, retireMs: 24 * 3600_000 };
const FEATURED_SNAPSHOTS = 'commons_featured_snapshots_v1';

/**
 * The board's featured slots : ONE slot per OPEN item, ranked by the SUM of its unexpired
 * bids (higher first; ties to the earlier first live bid). A bid on an item that has since closed
 * or whose item cannot be read — is not shown. A hidden account's bids and items show to that
 * account alone: its bids neither appear nor add to an item's rank for anyone else, and an item it
 * posted is left out.
 */
export async function listFeatured(
  deps: Pick<AgentBankDeps, 'db'>,
  board: FeaturedBoard,
  nowMs: number = Date.now(),
  viewerId: string | null = null,
): Promise<FeaturedSlot[]> {
  return (await listFeaturedPage(deps, board, nowMs, viewerId)).featured;
}

interface FeaturedSnapshot {
  generation: string;
  started_at: number;
  refresh_at_ms: number;
  expires_at_ms: number;
  page_count: number;
  visibility: string;
}

function featuredHead(db: Firestore, board: FeaturedBoard, viewerId: string | null) {
  return db.collection(FEATURED_SNAPSHOTS).doc(`${board}:${viewerId ?? ''}`);
}

function featuredPage(db: Firestore, generation: string, page: number) {
  return db.collection(FEATURED_SNAPSHOTS).doc(`${generation}:${page}`);
}

async function loadFeaturedItems(db: Firestore, board: FeaturedBoard, itemIds: string[]) {
  const collection = FEATURED_BOARD_ITEMS[board].collection;
  try {
    return await readDocsById(db, collection, itemIds);
  } catch {
    const rows = await Promise.all(itemIds.map(async id => {
      const doc = await db.collection(collection).doc(id).get().catch(() => null);
      return [id, doc?.data()] as const;
    }));
    return new Map(rows.flatMap(([id, item]) => item ? [[id, item]] : []));
  }
}

export async function listFeaturedPage(
  deps: Pick<AgentBankDeps, 'db'>, board: FeaturedBoard, nowMs: number, viewerId: string | null,
  cursor?: string,
): Promise<{ featured: FeaturedSlot[]; next_cursor: string | null; pending?: true }> {
  const { db } = deps;
  if (!isPrivateFirestore(db)) return { featured: (await rankFeatured(deps, board, nowMs, viewerId)).slots, next_cursor: null };
  const audience = viewerId && (await loadHiddenAccountsFor(db, [viewerId])).ids.has(viewerId) ? viewerId : null;
  const [head, visibility] = await Promise.all([featuredHead(db, board, audience).get(), hiddenAccountVisibilityRevision(db)]);
  const view = head.data() as FeaturedSnapshot | undefined;
  const usable = visibility !== null && view?.visibility === visibility && view.expires_at_ms > nowMs;
  if (!usable || view.refresh_at_ms <= nowMs) {
    try { await enqueueRelayTask(db, { kind: 'featured_board', id: `${board}:${audience ?? ''}` }); }
    catch { console.warn('[featured] ranking refresh could not be queued'); }
  }
  if (!usable) return { featured: [], next_cursor: null, pending: true };
  const page = cursor === undefined ? 0 : featuredCursorPage(cursor, view.generation);
  if (page >= view.page_count) return { featured: [], next_cursor: null };
  const slots: unknown = (await featuredPage(db, view.generation, page).get()).get('slots');
  if (!Array.isArray(slots) || slots.length > FEATURED_READ.pageSize) throw new Error('featured_snapshot_invalid');
  const typed = slots as FeaturedSlot[];
  const items = await loadFeaturedItems(db, board, typed.map(slot => slot.item_id));
  if (await hiddenAccountVisibilityRevision(db) !== visibility) return { featured: [], next_cursor: null, pending: true };
  const featured = typed.filter(slot => {
    const item = items.get(slot.item_id);
    return !isHiddenPrelaunchTest(item) && isFeaturedItemOpen(board, item, Date.now());
  });
  return { featured, next_cursor: page + 1 < view.page_count ? `${view.generation}:${page + 1}` : null };
}

function featuredCursorPage(cursor: string, generation: string): number {
  const match = /^([0-9a-f-]{36}):([1-9][0-9]{0,7})$/.exec(cursor);
  if (!match || match[1] !== generation) throw new ValidationError('Featured ranking refreshed. Request its first page.');
  return Number(match[2]);
}

export async function produceFeaturedSnapshot(db: Firestore, taskId: string): Promise<void> {
  const [boardId, audience] = taskId.split(':');
  const board = FEATURED_BOARDS.find(candidate => candidate === boardId);
  if (!board) throw new Error('featured_board_invalid');
  const viewerId = audience || null;
  const visibility = await hiddenAccountVisibilityRevision(db);
  if (visibility === null) return;
  const started = Date.now();
  const head = featuredHead(db, board, viewerId);
  const prior = await head.get();
  if (prior.get('visibility') === visibility && Number(prior.get('refresh_at_ms')) > started) return;
  const { slots, nextExpiry } = await rankFeatured({ db }, board, started, viewerId, true);
  const generation = randomUUID();
  const pages = Math.ceil(slots.length / FEATURED_READ.pageSize);
  for (let page = 0; page < pages; page++) {
    const first = page * FEATURED_READ.pageSize;
    const visible = slots.slice(first, first + FEATURED_READ.pageSize)
      .map(slot => ({ ...slot, burn_ids: slot.burn_ids.slice(0, FEATURED_READ.burnIds) }));
    await featuredPage(db, generation, page).create({
      slots: visible, expire_at: Timestamp.fromMillis(Date.now() + FEATURED_READ.retireMs),
    });
  }
  if (await hiddenAccountVisibilityRevision(db) !== visibility) return;
  const published = Date.now();
  const expires = Math.min(nextExpiry, published + FEATURED_READ.freshnessMs);
  if (expires <= published) return;
  await db.runTransaction(async tx => {
    const last = await tx.get(head);
    if (Number(last.get('started_at')) >= started) return;
    tx.set(head, { generation, started_at: started, refresh_at_ms: Math.min(expires, published + FEATURED_READ.refreshMs),
      expires_at_ms: expires, page_count: pages, visibility });
  });
}

/** Keep the common anonymous views warm even when the board has no readers. */
export async function refreshPublicFeaturedBoards(db: Firestore): Promise<void> {
  await Promise.all(FEATURED_BOARDS.map(board => produceFeaturedSnapshot(db, `${board}:`)));
}

async function rankFeatured(
  deps: Pick<AgentBankDeps, 'db'>, board: FeaturedBoard, nowMs: number, viewerId: string | null,
  freshVisibility = false,
): Promise<{ slots: FeaturedSlot[]; nextExpiry: number }> {
  const snap = await deps.db
    .collection(COMMONS_COLLECTIONS.FEATURED_PLACEMENTS)
    .where('board', '==', board)
    .where('featured_until', '>', nowMs)
    .get();
  if (snap.empty) return { slots: [], nextExpiry: Infinity };
  const hidden = await (freshVisibility ? computeHiddenAccounts(deps.db) : loadHiddenAccounts(deps.db));
  const live = snap.docs
    .map((d) => ({ id: d.id, placement: d.data() as FeaturedPlacement }))
    .filter(({ placement }) => typeof placement.item_id === 'string' && placement.item_id !== '')
    .filter(({ placement }) => !isHiddenFromViewer(hidden, placement.wallet_id, viewerId));
  // The range index orders by expiry. Keep document ID order for equal bid times,
  // as in the former board-only query.
  live.sort((a, b) => a.placement.created_at - b.placement.created_at ||
    Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));

  const byItem = new Map<string, FeaturedPlacement[]>();
  for (const { placement: p } of live) {
    const bids = byItem.get(p.item_id);
    if (bids) bids.push(p);
    else byItem.set(p.item_id, [p]);
  }

  const itemIds = [...byItem.keys()];
  const items = await loadFeaturedItems(deps.db, board, itemIds);

  const slots: Array<Omit<FeaturedSlot, 'rank'> & { total: bigint }> = [];
  let nextExpiry = Infinity;
  itemIds.forEach(id => {
    const item = items.get(id);
    if (isHiddenPrelaunchTest(item)) return;
    if (isHiddenFromViewer(hidden, item?.[ITEM_OWNER_FIELD], viewerId)) return;
    if (!isFeaturedItemOpen(board, item, nowMs)) return;
    const bids = byItem.get(id)!;
    const total = bids.reduce((sum, p) => sum + BigInt(p.amount_atomic || '0'), 0n);
    let lastExpiry = 0;
    for (const bid of bids) {
      nextExpiry = Math.min(nextExpiry, bid.featured_until);
      lastExpiry = Math.max(lastExpiry, bid.featured_until);
    }
    slots.push({
      item_id: id,
      wallet_id: bids[0].wallet_id,
      amount_atomic: total.toString(),
      total,
      featured_until: lastExpiry,
      burn_id: bids[0].burn_id,
      burn_ids: bids.map((p) => p.burn_id),
      bid_count: bids.length,
      first_bid_at: bids[0].created_at,
    });
  });
  slots.sort((a, b) => {
    if (a.total !== b.total) return a.total > b.total ? -1 : 1;
    return a.first_bid_at - b.first_bid_at;
  });
  return { slots: slots.map(({ total: _total, ...slot }, i) => ({ rank: i + 1, ...slot })), nextExpiry };
}

/** The live featured rank of one item on a board (null when not featured). */
export async function featuredRankOf(deps: Pick<AgentBankDeps, 'db'>, board: FeaturedBoard, itemId: string, nowMs: number = Date.now()): Promise<FeaturedSlot | null> {
  const slots = await listFeatured(deps, board, nowMs);
  return slots.find((s) => s.item_id === itemId) ?? null;
}
