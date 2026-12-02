/**
 * workBoardState — what the Work board holds after each load, and what it says when a read fails.
 *
 * The board makes seven reads on every focus. Each can fail on its own. Two rules hold for all of them:
 * a read that failed keeps what was already on screen (it never turns a full list into an empty one),
 * and a read that failed is said so on every list it feeds (a failed read never passes for "nothing
 * here", and part of a list never passes for the whole one). A list that the failed read does not
 * feed says nothing: a person's own posts, fully loaded, are not marked failed because the public
 * list beside them did not load.
 */
import type { FeaturedSlot, HumanJob, MarketOffer, WantView } from './CommonsService';
import { readOpenWants, type WantPageRead, type WorkFilter, type WorkTab } from './workBoard';

/** The viewer's own jobs: the ones they posted and the ones they were hired for. */
export interface MyJobs {
  posted: HumanJob[];
  assigned: HumanJob[];
}

/** The board's readers. The screen supplies the relay calls; tests supply their own. */
export interface BoardReaders {
  jobs: () => Promise<{ jobs: HumanJob[]; featured: FeaturedSlot[] }>;
  wantPage: WantPageRead;
  featuredWants: () => Promise<{ featured: FeaturedSlot[] }>;
  myJobs: () => Promise<MyJobs>;
  /** One page of the viewer's own wants (the relay's caller-scoped read). */
  myWantPage: WantPageRead;
  offers: () => Promise<{ offers: MarketOffer[] }>;
  myOffers: (walletId: string) => Promise<{ offers: MarketOffer[] }>;
}

/** One load's answers. Null is a read that failed, or one that was not made (no wallet). */
export interface BoardLoad {
  jobs: { jobs: HumanJob[]; featured: FeaturedSlot[] } | null;
  wants: WantView[] | null;
  featuredWants: FeaturedSlot[] | null;
  myJobs: MyJobs | null;
  /** The viewer's own open wants. */
  myWants: WantView[] | null;
  offers: MarketOffer[] | null;
  myOffers: MarketOffer[] | null;
}

/** Which reads failed on the latest load. */
export interface BoardFailures {
  jobs: boolean;
  wants: boolean;
  myJobs: boolean;
  myWants: boolean;
  offers: boolean;
  myOffers: boolean;
}

export interface BoardState {
  /** Whose own posts `myJobs` and `myOffers` are. */
  owner: string | null;
  /** Null until the first load settles. */
  jobs: HumanJob[] | null;
  wants: WantView[] | null;
  offers: MarketOffer[] | null;
  featuredJobs: FeaturedSlot[];
  featuredWants: FeaturedSlot[];
  myJobs: MyJobs;
  myWants: WantView[];
  myOffers: MarketOffer[];
  failed: BoardFailures;
}

export const EMPTY_BOARD: BoardState = {
  owner: null,
  jobs: null,
  wants: null,
  offers: null,
  featuredJobs: [],
  featuredWants: [],
  myJobs: { posted: [], assigned: [] },
  myWants: [],
  myOffers: [],
  failed: { jobs: false, wants: false, myJobs: false, myWants: false, offers: false, myOffers: false },
};

/**
 * Make the board's reads. Each settles on its own: one that fails answers null and the rest still
 * land. The viewer's own reads are made only with a wallet.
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
    readOpenWants(readers.wantPage).catch(failed('wants')),
    // The featured order is decoration on the want list: without it the wants show unranked.
    readers.featuredWants().catch(() => null),
    myId ? readers.myJobs().catch(failed('myJobs')) : Promise.resolve(null),
    myId ? readOpenWants(readers.myWantPage).catch(failed('myWants')) : Promise.resolve(null),
    readers.offers().catch(failed('offers')),
    myId ? readers.myOffers(myId).catch(failed('myOffers')) : Promise.resolve(null),
  ]);
  return {
    jobs,
    wants,
    featuredWants: wantSlots ? wantSlots.featured : null,
    myJobs: myJobs ? { posted: myJobs.posted, assigned: myJobs.assigned } : null,
    myWants,
    offers: offers ? offers.offers : null,
    myOffers: myOffers ? myOffers.offers : null,
  };
}

/** The board after a load. `myId` is the wallet the load was made for. */
export function applyBoardLoad(prev: BoardState, load: BoardLoad, myId: string | null): BoardState {
  // Another wallet's own posts are never carried over as this wallet's.
  const sameOwner = prev.owner === myId;
  const keptMyJobs = sameOwner ? prev.myJobs : EMPTY_BOARD.myJobs;
  const keptMyWants = sameOwner ? prev.myWants : EMPTY_BOARD.myWants;
  const keptMyOffers = sameOwner ? prev.myOffers : EMPTY_BOARD.myOffers;
  return {
    owner: myId,
    jobs: load.jobs ? load.jobs.jobs : prev.jobs ?? [],
    featuredJobs: load.jobs ? load.jobs.featured : prev.featuredJobs,
    wants: load.wants ?? prev.wants ?? [],
    featuredWants: load.featuredWants ?? prev.featuredWants,
    offers: load.offers ?? prev.offers ?? [],
    myJobs: myId === null ? EMPTY_BOARD.myJobs : load.myJobs ?? keptMyJobs,
    myWants: myId === null ? EMPTY_BOARD.myWants : load.myWants ?? keptMyWants,
    myOffers: myId === null ? EMPTY_BOARD.myOffers : load.myOffers ?? keptMyOffers,
    failed: {
      jobs: load.jobs === null,
      wants: load.wants === null,
      myJobs: myId !== null && load.myJobs === null,
      myWants: myId !== null && load.myWants === null,
      offers: load.offers === null,
      myOffers: myId !== null && load.myOffers === null,
    },
  };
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
