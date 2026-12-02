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
 * Open requests (wants) are read a page at a time: the first page on every load, the next when the
 * person scrolls near the end of the list. Opening the board therefore makes the same reads however
 * many open requests exist, every one stays reachable by scrolling, and a long list is never a failed
 * read. A further page that fails to load says so at the end of the list, with a retry.
 */
import type { FeaturedSlot, HumanJob, MarketOffer, WantView } from './CommonsService';
import { appendWants, readWantPage, type WantPage, type WantPageRead, type WorkFilter, type WorkTab } from './workBoard';

/** The viewer's own jobs: the ones they posted and the ones they were hired for. */
export interface MyJobs {
  posted: HumanJob[];
  assigned: HumanJob[];
}

/** The board's readers. The screen supplies the relay calls; tests supply their own. */
export interface BoardReaders {
  jobs: () => Promise<{ jobs: HumanJob[]; featured: FeaturedSlot[] }>;
  wantPage: WantPageRead;
  /** The featured slots, and the open want behind each (so the boosted ones show without paging). */
  featuredWants: () => Promise<{ featured: FeaturedSlot[]; wants?: WantView[] }>;
  myJobs: () => Promise<MyJobs>;
  /** One page of the viewer's own wants (the relay's caller-scoped read). */
  myWantPage: WantPageRead;
  offers: () => Promise<{ offers: MarketOffer[] }>;
  myOffers: (walletId: string) => Promise<{ offers: MarketOffer[] }>;
}

/** One load's answers. Null is a read that failed, or one that was not made (no wallet). */
export interface BoardLoad {
  jobs: { jobs: HumanJob[]; featured: FeaturedSlot[] } | null;
  /** The first page of open wants. */
  wants: WantPage | null;
  featuredWants: { featured: FeaturedSlot[]; wants: WantView[] } | null;
  myJobs: MyJobs | null;
  /** The first page of the viewer's own open wants. */
  myWants: WantPage | null;
  offers: MarketOffer[] | null;
  myOffers: MarketOffer[] | null;
}

/** Which reads failed on the latest load, and whether the latest read of a further page failed. */
export interface BoardFailures {
  jobs: boolean;
  wants: boolean;
  myJobs: boolean;
  myWants: boolean;
  offers: boolean;
  myOffers: boolean;
  moreWants: boolean;
  moreMyWants: boolean;
}

/** A want list the board reads a page at a time. */
export type PagedWants = 'wants' | 'myWants';

export interface BoardState {
  /** Whose own posts `myJobs`, `myWants` and `myOffers` are. */
  owner: string | null;
  /** Null until the first load settles. */
  jobs: HumanJob[] | null;
  /** The open wants read so far, page by page. */
  wants: WantView[] | null;
  /** Where the next page of open wants starts; null when there is none. */
  wantsNext: string | null;
  /** How many pages of open wants have been read. */
  wantPages: number;
  offers: MarketOffer[] | null;
  featuredJobs: FeaturedSlot[];
  featuredWants: FeaturedSlot[];
  /** The open want behind each featured slot. */
  featuredWantViews: WantView[];
  myJobs: MyJobs;
  myWants: WantView[];
  myWantsNext: string | null;
  myWantPages: number;
  myOffers: MarketOffer[];
  failed: BoardFailures;
}

export const NO_FAILURES: BoardFailures = {
  jobs: false, wants: false, myJobs: false, myWants: false, offers: false, myOffers: false, moreWants: false, moreMyWants: false,
};

export const EMPTY_BOARD: BoardState = {
  owner: null,
  jobs: null,
  wants: null,
  wantsNext: null,
  wantPages: 0,
  offers: null,
  featuredJobs: [],
  featuredWants: [],
  featuredWantViews: [],
  myJobs: { posted: [], assigned: [] },
  myWants: [],
  myWantsNext: null,
  myWantPages: 0,
  myOffers: [],
  failed: NO_FAILURES,
};

/**
 * Make the board's reads: the first page of each paged list and the whole of the rest. Each settles
 * on its own: one that fails answers null and the rest still land. The viewer's own reads are made
 * only with a wallet. The number of reads is the same however many open requests exist.
 */
export async function readBoard(
  readers: BoardReaders, myId: string | null, onError: (read: keyof BoardFailures, err: unknown) => void = () => undefined,
): Promise<BoardLoad> {
  const failed = (read: keyof BoardFailures) => (err: unknown): null => {
    onError(read, err);
    return null;
  };
  const [jobs, wants, wantSlots, myJobs, myWants, offers, myOffers] = await Promise.all([
    readers.jobs().catch(failed('jobs')),
    readWantPage(readers.wantPage).catch(failed('wants')),
    // The featured order is decoration on the want list: without it the wants show unranked.
    readers.featuredWants().catch(() => null),
    myId ? readers.myJobs().catch(failed('myJobs')) : Promise.resolve(null),
    myId ? readWantPage(readers.myWantPage).catch(failed('myWants')) : Promise.resolve(null),
    readers.offers().catch(failed('offers')),
    myId ? readers.myOffers(myId).catch(failed('myOffers')) : Promise.resolve(null),
  ]);
  return {
    jobs,
    wants,
    featuredWants: wantSlots ? { featured: wantSlots.featured, wants: (wantSlots.wants ?? []).filter((w) => w.status === 'open') } : null,
    myJobs: myJobs ? { posted: myJobs.posted, assigned: myJobs.assigned } : null,
    myWants,
    offers: offers ? offers.offers : null,
    myOffers: myOffers ? myOffers.offers : null,
  };
}

/**
 * A first page over the pages already read. On a fresh load (`reset`, or nothing past the first page
 * yet) the first page is the list. Otherwise the pages read further down stay below it and the list
 * goes on where it was, so coming back to the board does not drop what the person scrolled to.
 */
function overFirstPage(
  have: readonly WantView[] | null, pages: number, next: string | null, first: WantPage, reset: boolean,
): { list: WantView[]; next: string | null; pages: number } {
  if (reset || pages <= 1 || have === null) return { list: first.wants, next: first.next, pages: 1 };
  return { list: appendWants(first.wants, have), next, pages };
}

/**
 * The board after a load. `myId` is the wallet the load was made for. `reset` (a pull to refresh)
 * starts every paged list over at its first page.
 */
export function applyBoardLoad(prev: BoardState, load: BoardLoad, myId: string | null, reset: boolean = false): BoardState {
  // Another wallet's own posts are never carried over as this wallet's.
  const sameOwner = prev.owner === myId;
  const keptMyJobs = sameOwner ? prev.myJobs : EMPTY_BOARD.myJobs;
  const keptMyOffers = sameOwner ? prev.myOffers : EMPTY_BOARD.myOffers;
  const kept = sameOwner
    ? { list: prev.myWants, next: prev.myWantsNext, pages: prev.myWantPages }
    : { list: EMPTY_BOARD.myWants, next: null, pages: 0 };
  const wants = load.wants
    ? overFirstPage(prev.wants, prev.wantPages, prev.wantsNext, load.wants, reset)
    : { list: prev.wants ?? [], next: prev.wantsNext, pages: prev.wantPages };
  const mine = myId === null
    ? { list: EMPTY_BOARD.myWants, next: null, pages: 0 }
    : load.myWants
      ? overFirstPage(kept.list, kept.pages, kept.next, load.myWants, reset || !sameOwner)
      : kept;
  return {
    owner: myId,
    jobs: load.jobs ? load.jobs.jobs : prev.jobs ?? [],
    featuredJobs: load.jobs ? load.jobs.featured : prev.featuredJobs,
    wants: wants.list,
    wantsNext: wants.next,
    wantPages: wants.pages,
    featuredWants: load.featuredWants ? load.featuredWants.featured : prev.featuredWants,
    featuredWantViews: load.featuredWants ? load.featuredWants.wants : prev.featuredWantViews,
    offers: load.offers ?? prev.offers ?? [],
    myJobs: myId === null ? EMPTY_BOARD.myJobs : load.myJobs ?? keptMyJobs,
    myWants: mine.list,
    myWantsNext: mine.next,
    myWantPages: mine.pages,
    myOffers: myId === null ? EMPTY_BOARD.myOffers : load.myOffers ?? keptMyOffers,
    failed: {
      jobs: load.jobs === null,
      wants: load.wants === null,
      myJobs: myId !== null && load.myJobs === null,
      myWants: myId !== null && load.myWants === null,
      offers: load.offers === null,
      myOffers: myId !== null && load.myOffers === null,
      moreWants: false,
      moreMyWants: false,
    },
  };
}

/** The paged list the person reaches by scrolling the list on screen, or null when it is not paged. */
export function pagedListFor(tab: WorkTab, filter: WorkFilter): PagedWants | null {
  if (tab !== 'hiring') return null;
  return filter === 'mine' ? 'myWants' : 'wants';
}

/** Where the next page of `list` starts, or null when it has none to read. */
export function nextCursor(state: BoardState, list: PagedWants): string | null {
  return list === 'wants' ? state.wantsNext : state.myWantsNext;
}

/** Read the next page of `list`, starting at `cursor`. Null when the read failed. */
export async function readMoreWants(readers: BoardReaders, list: PagedWants, cursor: string): Promise<WantPage | null> {
  return readWantPage(list === 'wants' ? readers.wantPage : readers.myWantPage, cursor).catch(() => null);
}

/**
 * The board after reading the page of `list` that starts at `cursor`. A page that no longer follows
 * on (a load started the list over meanwhile, or the viewer changed) is dropped. A failed read keeps
 * the list and its cursor, so the same page can be asked for again.
 */
export function applyMoreWants(
  prev: BoardState, list: PagedWants, cursor: string, page: WantPage | null, myId: string | null,
): BoardState {
  if (nextCursor(prev, list) !== cursor) return prev;
  if (list === 'myWants' && prev.owner !== myId) return prev;
  if (page === null) {
    return { ...prev, failed: { ...prev.failed, [list === 'wants' ? 'moreWants' : 'moreMyWants']: true } };
  }
  if (list === 'wants') {
    return {
      ...prev,
      wants: appendWants(prev.wants ?? [], page.wants),
      wantsNext: page.next,
      wantPages: prev.wantPages + 1,
      failed: { ...prev.failed, moreWants: false },
    };
  }
  return {
    ...prev,
    myWants: appendWants(prev.myWants, page.wants),
    myWantsNext: page.next,
    myWantPages: prev.myWantPages + 1,
    failed: { ...prev.failed, moreMyWants: false },
  };
}

/** Whether the latest read of a further page of `list` failed. */
export function moreFailed(failed: BoardFailures, list: PagedWants): boolean {
  return list === 'wants' ? failed.moreWants : failed.moreMyWants;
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
