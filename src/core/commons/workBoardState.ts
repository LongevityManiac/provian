/**
 * workBoardState — what the Work board holds after each load, and what it says when a read fails.
 *
 * The board makes seven reads on every focus. Each can fail on its own. Two rules hold for all of them:
 * a read that failed keeps what was already on screen (it never turns a full list into an empty one),
 * and a read that failed is said so on every list it feeds (a failed read never passes for "nothing
 * here", and part of a list never passes for the whole one). A list that the failed read does not
 * feed says nothing: a person's own posts, fully loaded, are not marked failed because the public
 * list beside them did not load.
 *
 * Open jobs, open requests (wants) and standing offers — the public lists and the viewer's own wants
 * and offers — are read a page at a time: the first page on every load, the next when the person
 * scrolls near the end of the list. Opening the board therefore makes the same reads however many
 * open items exist, every one stays reachable by scrolling, and a long list is never a failed read.
 * A further page that fails to load says so at the end of the list, with a retry.
 */
import type { FeaturedSlot, HumanJob, MarketOffer, WantView } from './CommonsService';
import { formatUsdcAmount } from './humanJobFormat';
import { appendWants, readWantPage, wantCeilingPvt, type WantPage, type WantPageRead, type WorkFilter, type WorkTab } from './workBoard';

/** Open jobs, and standing offers, read per page. */
export const JOB_PAGE_SIZE = 50;
export const OFFER_PAGE_SIZE = 50;

/** The viewer's own jobs: the ones they posted and the ones they were hired for. */
export interface MyJobs {
  posted: HumanJob[];
  assigned: HumanJob[];
}

/** One page of a list and where the next one starts (null at the end). */
export interface ItemPage<T> {
  items: T[];
  next: string | null;
}

/** One page of open jobs, with the featured slots (read with the first page). */
export interface JobPage {
  jobs: HumanJob[];
  featured: FeaturedSlot[];
  next: string | null;
}

/** The board's readers. The screen supplies the relay calls; tests supply their own. */
export interface BoardReaders {
  /** One page of open jobs, starting at `cursor` (none for the first). */
  jobPage: (cursor: string | null) => Promise<{ jobs: HumanJob[]; featured: FeaturedSlot[]; next_cursor?: string | null }>;
  wantPage: WantPageRead;
  /** The featured slots, and the open want behind each (so the boosted ones show without paging). */
  featuredWants: () => Promise<{ featured: FeaturedSlot[]; wants?: WantView[] }>;
  myJobs: () => Promise<MyJobs>;
  /** One page of the viewer's own wants (the relay's caller-scoped read). */
  myWantPage: WantPageRead;
  /** One page of open offers, starting at `cursor`. */
  offerPage: (cursor: string | null) => Promise<{ offers: MarketOffer[]; next_cursor?: string | null }>;
  /** One page of the viewer's own offers, starting at `cursor`. */
  myOfferPage: (walletId: string, cursor: string | null) => Promise<{ offers: MarketOffer[]; next_cursor?: string | null }>;
}

/** One load's answers. Null is a read that failed, or one that was not made (no wallet). */
export interface BoardLoad {
  /** The first page of open jobs. */
  jobs: JobPage | null;
  /** The first page of open wants. */
  wants: WantPage | null;
  featuredWants: { featured: FeaturedSlot[]; wants: WantView[] } | null;
  myJobs: MyJobs | null;
  /** The first page of the viewer's own open wants. */
  myWants: WantPage | null;
  /** The first page of open offers. */
  offers: ItemPage<MarketOffer> | null;
  /** The first page of the viewer's own offers. */
  myOffers: ItemPage<MarketOffer> | null;
}

/** A list the board reads a page at a time. */
export type PagedList = 'jobs' | 'wants' | 'myWants' | 'offers' | 'myOffers';
/** The want lists among them. */
export type PagedWants = 'wants' | 'myWants';
export const PAGED_LISTS: readonly PagedList[] = ['jobs', 'wants', 'myWants', 'offers', 'myOffers'];

/** Which reads failed on the latest load, and whether the latest read of a further page of each list failed. */
export interface BoardFailures {
  jobs: boolean;
  wants: boolean;
  myJobs: boolean;
  myWants: boolean;
  offers: boolean;
  myOffers: boolean;
  moreJobs: boolean;
  moreWants: boolean;
  moreMyWants: boolean;
  moreOffers: boolean;
  moreMyOffers: boolean;
}

/** The flag that says a further page of `list` failed. */
const MORE_FLAG: Record<PagedList, keyof BoardFailures> = {
  jobs: 'moreJobs', wants: 'moreWants', myWants: 'moreMyWants', offers: 'moreOffers', myOffers: 'moreMyOffers',
};

/** The lists whose items are the viewer's own (a page read for another wallet is never kept). */
const OWN_LISTS: ReadonlySet<PagedList> = new Set(['myWants', 'myOffers']);

export interface BoardState {
  /** Whose own posts `myJobs`, `myWants` and `myOffers` are. */
  owner: string | null;
  /** The open jobs read so far, page by page. Null until the first load settles. */
  jobs: HumanJob[] | null;
  /** The open wants read so far, page by page. */
  wants: WantView[] | null;
  /** The open offers read so far, page by page. */
  offers: MarketOffer[] | null;
  featuredJobs: FeaturedSlot[];
  featuredWants: FeaturedSlot[];
  /** The open want behind each featured slot. */
  featuredWantViews: WantView[];
  myJobs: MyJobs;
  myWants: WantView[];
  myOffers: MarketOffer[];
  /** Where the next page of each paged list starts; null when there is none. */
  next: Record<PagedList, string | null>;
  /** How many pages of each paged list have been read. */
  pages: Record<PagedList, number>;
  failed: BoardFailures;
}

export const NO_FAILURES: BoardFailures = {
  jobs: false, wants: false, myJobs: false, myWants: false, offers: false, myOffers: false,
  moreJobs: false, moreWants: false, moreMyWants: false, moreOffers: false, moreMyOffers: false,
};

const NO_CURSORS: Record<PagedList, string | null> = { jobs: null, wants: null, myWants: null, offers: null, myOffers: null };
const NO_PAGES: Record<PagedList, number> = { jobs: 0, wants: 0, myWants: 0, offers: 0, myOffers: 0 };

export const EMPTY_BOARD: BoardState = {
  owner: null,
  jobs: null,
  wants: null,
  offers: null,
  featuredJobs: [],
  featuredWants: [],
  featuredWantViews: [],
  myJobs: { posted: [], assigned: [] },
  myWants: [],
  myOffers: [],
  next: NO_CURSORS,
  pages: NO_PAGES,
  failed: NO_FAILURES,
};

/** A cursor that does not move fails the read: a list that cannot go on is said so, never shown as finished. */
function nextOf(cursor: string | null, next: string | null | undefined): string | null {
  const n = next ?? null;
  if (n !== null && n === cursor) throw new Error('board_cursor_repeated');
  return n;
}

/** One page of open jobs, starting at `cursor`. */
export async function readJobPage(readers: Pick<BoardReaders, 'jobPage'>, cursor: string | null = null): Promise<JobPage> {
  const r = await readers.jobPage(cursor);
  return { jobs: r.jobs.filter((job) => job.status === 'open'), featured: r.featured, next: nextOf(cursor, r.next_cursor) };
}

/** One page of offers (the public list, or the viewer's own), starting at `cursor`. */
export async function readOfferPage(
  read: (cursor: string | null) => Promise<{ offers: MarketOffer[]; next_cursor?: string | null }>, cursor: string | null = null,
): Promise<ItemPage<MarketOffer>> {
  const r = await read(cursor);
  return { items: r.offers, next: nextOf(cursor, r.next_cursor) };
}

/**
 * Make the board's reads: the first page of each paged list and the whole of the rest. Each settles
 * on its own: one that fails answers null and the rest still land. The viewer's own reads are made
 * only with a wallet. The number of reads is the same however many open items exist.
 */
export async function readBoard(
  readers: BoardReaders, myId: string | null, onError: (read: keyof BoardFailures, err: unknown) => void = () => undefined,
): Promise<BoardLoad> {
  const failed = (read: keyof BoardFailures) => (err: unknown): null => {
    onError(read, err);
    return null;
  };
  const [jobs, wants, wantSlots, myJobs, myWants, offers, myOffers] = await Promise.all([
    readJobPage(readers).catch(failed('jobs')),
    readWantPage(readers.wantPage).catch(failed('wants')),
    // The featured order is decoration on the want list: without it the wants show unranked.
    readers.featuredWants().catch(() => null),
    myId ? readers.myJobs().catch(failed('myJobs')) : Promise.resolve(null),
    myId ? readWantPage(readers.myWantPage).catch(failed('myWants')) : Promise.resolve(null),
    readOfferPage(readers.offerPage).catch(failed('offers')),
    myId ? readOfferPage((cursor) => readers.myOfferPage(myId, cursor)).catch(failed('myOffers')) : Promise.resolve(null),
  ]);
  return {
    jobs,
    wants,
    featuredWants: wantSlots ? { featured: wantSlots.featured, wants: (wantSlots.wants ?? []).filter((w) => w.status === 'open') } : null,
    myJobs: myJobs ? { posted: myJobs.posted, assigned: myJobs.assigned } : null,
    myWants,
    offers,
    myOffers,
  };
}

/**
 * The board after a load. `myId` is the wallet the load was made for. A load that read a list's first
 * page starts that list over from it: pages read further down earlier are dropped, so an item that
 * closed since is never shown as open, and scrolling reads them again.
 */
export function applyBoardLoad(prev: BoardState, load: BoardLoad, myId: string | null): BoardState {
  // Another wallet's own posts are never carried over as this wallet's.
  const sameOwner = prev.owner === myId;
  const keptMyJobs = sameOwner ? prev.myJobs : EMPTY_BOARD.myJobs;
  type Paged<T> = { list: T[]; next: string | null; pages: number };
  const fresh = <T>(page: { items: T[]; next: string | null }): Paged<T> => ({ list: page.items, next: page.next, pages: 1 });
  const keep = <T>(list: T[] | null, key: PagedList): Paged<T> => ({ list: list ?? [], next: prev.next[key], pages: prev.pages[key] });
  const none = <T>(): Paged<T> => ({ list: [], next: null, pages: 0 });
  const own = <T>(page: { items: T[]; next: string | null } | null, list: T[], key: PagedList): Paged<T> => (myId === null
    ? none<T>()
    : page ? fresh(page) : sameOwner ? keep(list, key) : none<T>());

  const jobs = load.jobs ? fresh({ items: load.jobs.jobs, next: load.jobs.next }) : keep(prev.jobs, 'jobs');
  const wants = load.wants ? fresh({ items: load.wants.wants, next: load.wants.next }) : keep(prev.wants, 'wants');
  const offers = load.offers ? fresh(load.offers) : keep(prev.offers, 'offers');
  const myWants = own(load.myWants ? { items: load.myWants.wants, next: load.myWants.next } : null, prev.myWants, 'myWants');
  const myOffers = own(load.myOffers, prev.myOffers, 'myOffers');
  return {
    owner: myId,
    jobs: jobs.list,
    featuredJobs: load.jobs ? load.jobs.featured : prev.featuredJobs,
    wants: wants.list,
    featuredWants: load.featuredWants ? load.featuredWants.featured : prev.featuredWants,
    // A featured want shown from an earlier load could have closed since: a failed featured read shows none.
    featuredWantViews: load.featuredWants ? load.featuredWants.wants : [],
    offers: offers.list,
    myJobs: myId === null ? EMPTY_BOARD.myJobs : load.myJobs ?? keptMyJobs,
    myWants: myWants.list,
    myOffers: myOffers.list,
    next: { jobs: jobs.next, wants: wants.next, myWants: myWants.next, offers: offers.next, myOffers: myOffers.next },
    pages: { jobs: jobs.pages, wants: wants.pages, myWants: myWants.pages, offers: offers.pages, myOffers: myOffers.pages },
    failed: {
      ...NO_FAILURES,
      jobs: load.jobs === null,
      wants: load.wants === null,
      myJobs: myId !== null && load.myJobs === null,
      myWants: myId !== null && load.myWants === null,
      offers: load.offers === null,
      myOffers: myId !== null && load.myOffers === null,
    },
  };
}

/** The paged lists the person reaches by scrolling the list on screen. */
export function pagedListsFor(tab: WorkTab, filter: WorkFilter): PagedList[] {
  if (tab === 'hiring') return filter === 'mine' ? ['myWants'] : ['jobs', 'wants'];
  return filter === 'mine' ? ['myOffers'] : ['offers'];
}

/** Where the next page of `list` starts, or null when it has none to read. */
export function nextCursor(state: Pick<BoardState, 'next'>, list: PagedList): string | null {
  return state.next[list];
}

/** A page of any paged list, as the board appends it. */
export type AnyPage = ItemPage<HumanJob> | ItemPage<WantView> | ItemPage<MarketOffer>;

/** Read the next page of `list`, starting at `cursor`. Null when the read failed. */
export async function readMore(readers: BoardReaders, list: PagedList, cursor: string, myId: string | null): Promise<AnyPage | null> {
  try {
    switch (list) {
      case 'jobs': {
        const page = await readJobPage(readers, cursor);
        return { items: page.jobs, next: page.next };
      }
      case 'wants':
      case 'myWants': {
        const page = await readWantPage(list === 'wants' ? readers.wantPage : readers.myWantPage, cursor);
        return { items: page.wants, next: page.next };
      }
      case 'offers':
        return await readOfferPage(readers.offerPage, cursor);
      case 'myOffers':
        if (myId === null) return null;
        return await readOfferPage((c) => readers.myOfferPage(myId, c), cursor);
    }
  } catch {
    return null;
  }
}

/** `more` added after `have`, each item once (by `idOf`), in the order read. */
function appendById<T>(have: readonly T[], more: readonly T[], idOf: (item: T) => string): T[] {
  const seen = new Set(have.map(idOf));
  const out = [...have];
  for (const item of more) {
    const id = idOf(item);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

/**
 * The board after reading the page of `list` that starts at `cursor`. A page that no longer follows
 * on (a load started the list over meanwhile, or the viewer changed) is dropped. A failed read keeps
 * the list and its cursor, so the same page can be asked for again.
 */
export function applyMore(prev: BoardState, list: PagedList, cursor: string, page: AnyPage | null, myId: string | null): BoardState {
  if (nextCursor(prev, list) !== cursor) return prev;
  if (OWN_LISTS.has(list) && prev.owner !== myId) return prev;
  if (page === null) return { ...prev, failed: { ...prev.failed, [MORE_FLAG[list]]: true } };
  const moved = {
    next: { ...prev.next, [list]: page.next },
    pages: { ...prev.pages, [list]: prev.pages[list] + 1 },
    failed: { ...prev.failed, [MORE_FLAG[list]]: false },
  };
  switch (list) {
    case 'jobs':
      return { ...prev, ...moved, jobs: appendById(prev.jobs ?? [], page.items as HumanJob[], (j) => j.job_id) };
    case 'wants':
      return { ...prev, ...moved, wants: appendWants(prev.wants ?? [], page.items as WantView[]) };
    case 'myWants':
      return { ...prev, ...moved, myWants: appendWants(prev.myWants, page.items as WantView[]) };
    case 'offers':
      return { ...prev, ...moved, offers: appendById(prev.offers ?? [], page.items as MarketOffer[], (o) => o.offer_id) };
    case 'myOffers':
      return { ...prev, ...moved, myOffers: appendById(prev.myOffers, page.items as MarketOffer[], (o) => o.offer_id) };
  }
}

/** Whether the latest read of a further page of `list` failed. */
export function moreFailed(failed: BoardFailures, list: PagedList): boolean {
  return failed[MORE_FLAG[list]];
}

/** The open wants the Hiring list shows: the featured ones (wherever they are in the pages) and every page read. */
export function boardWants(state: Pick<BoardState, 'featuredWantViews' | 'wants'>): WantView[] | null {
  if (state.wants === null) return null;
  return appendWants(state.featuredWantViews, state.wants);
}

/** How close to the end of the list (in points) the next page is read. */
export const LOAD_MORE_DISTANCE = 600;

/** Whether the person has scrolled near enough to the end to read the next page. */
export function nearListEnd(
  view: { viewportHeight: number; offsetY: number; contentHeight: number }, distance: number = LOAD_MORE_DISTANCE,
): boolean {
  if (view.viewportHeight <= 0 || view.contentHeight <= 0) return false;
  return view.viewportHeight + view.offsetY >= view.contentHeight - distance;
}

/**
 * Whether the list on screen is missing something a failed read should have given it.
 *
 * Hiring is everyone's open jobs and open wants; under Mine it is the viewer's own jobs and their own
 * open wants, each from its own caller-scoped read. For hire is everyone's open offers; under Mine it
 * is the viewer's own offers.
 */
export function boardFailed(failed: BoardFailures, tab: WorkTab, filter: WorkFilter): boolean {
  if (tab === 'hiring') return filter === 'mine' ? failed.myJobs || failed.myWants : failed.jobs || failed.wants;
  return filter === 'mine' ? failed.myOffers : failed.offers;
}

/** A want as the relay serves it: a PVT ceiling, a USDC ceiling, both or neither. */
export type WantMoneyFields = Pick<WantView, 'budget_max_pvt'> & { budget_max_usdc?: number | null };

/**
 * The copy key and values of a want card's money line: the ceilings the want carries, in the
 * currencies it names (PVT, USDC, or both). A want that names only USDC never reads as a PVT post.
 */
export function wantMoney(want: WantMoneyFields): { key: string; values?: Record<string, string> } {
  const pvt = wantCeilingPvt(want);
  const usdc = formatUsdcAmount(want.budget_max_usdc ?? null);
  if (pvt && usdc) return { key: 'work.openToOffersUpToBoth', values: { pvt, usdc } };
  if (usdc) return { key: 'work.openToOffersUpToAmount', values: { amount: usdc } };
  if (pvt) return { key: 'work.openToOffersUpTo', values: { amount: pvt } };
  return { key: 'work.openToOffers' };
}
