/** What the Work board holds after a load, and what it says when a read fails. */
import { describe, it, expect, vi } from 'vitest';
import type { FeaturedSlot, HumanJob, MarketOffer, WantView } from './CommonsService';
import {
  applyBoardLoad, boardFailed, EMPTY_BOARD, readBoard,
  type BoardFailures, type BoardLoad, type BoardReaders, type BoardState,
} from './workBoardState';

const job = (id: string): HumanJob => ({ job_id: id, status: 'open' } as HumanJob);
const want = (id: string): WantView => ({ want_id: id, status: 'open' } as WantView);
const offer = (id: string): MarketOffer => ({ offer_id: id, status: 'open' } as MarketOffer);
const slot = (id: string): FeaturedSlot => ({ target_id: id } as unknown as FeaturedSlot);

const ME = 'wallet_me';
const OK: BoardLoad = {
  jobs: { jobs: [job('j1')], featured: [slot('j1')] },
  wants: [want('w1')],
  featuredWants: [slot('w1')],
  myJobs: { posted: [job('mine')], assigned: [] },
  myWants: [want('my-want')],
  offers: [offer('o1')],
  myOffers: [offer('my-offer')],
};
const NONE_FAILED: BoardFailures = { jobs: false, wants: false, myJobs: false, myWants: false, offers: false, myOffers: false };

function readers(over: Partial<BoardReaders> = {}): BoardReaders {
  return {
    jobs: async () => ({ jobs: [job('j1')], featured: [slot('j1')] }),
    wantPage: async () => ({ wants: [want('w1')], next_cursor: null }),
    featuredWants: async () => ({ featured: [slot('w1')] }),
    myJobs: async () => ({ posted: [job('mine')], assigned: [] }),
    myWantPage: async () => ({ wants: [want('my-want')], next_cursor: null }),
    offers: async () => ({ offers: [offer('o1')] }),
    myOffers: async () => ({ offers: [offer('my-offer')] }),
    ...over,
  };
}
const offline = async (): Promise<never> => { throw new Error('offline'); };

describe('readBoard — each read settles on its own', () => {
  it('reads everything for a signed-in viewer, and asks for their own offers by wallet', async () => {
    const myOffers = vi.fn(async () => ({ offers: [offer('my-offer')] }));
    expect(await readBoard(readers({ myOffers }), ME)).toEqual(OK);
    expect(myOffers).toHaveBeenCalledWith(ME);
  });

  it('makes no own-post reads without a wallet', async () => {
    const myJobs = vi.fn(readers().myJobs);
    const myWantPage = vi.fn(readers().myWantPage);
    const myOffers = vi.fn(readers().myOffers);
    const load = await readBoard(readers({ myJobs, myWantPage, myOffers }), null);
    expect(load.myJobs).toBeNull();
    expect(load.myWants).toBeNull();
    expect(load.myOffers).toBeNull();
    expect(myJobs).not.toHaveBeenCalled();
    expect(myWantPage).not.toHaveBeenCalled();
    expect(myOffers).not.toHaveBeenCalled();
  });

  it('RED: one failed read answers null for that list only, and is reported', async () => {
    const readerOf = { jobs: 'jobs', myJobs: 'myJobs', myWants: 'myWantPage', offers: 'offers', myOffers: 'myOffers' } as const;
    for (const key of ['jobs', 'myJobs', 'myWants', 'offers', 'myOffers'] as const) {
      const reported: string[] = [];
      const load = await readBoard(readers({ [readerOf[key]]: offline }), ME, (read) => reported.push(read));
      expect(load[key]).toBeNull();
      expect(Object.entries(load).filter(([, value]) => value === null).map(([name]) => name)).toEqual([key]);
      expect(reported).toEqual([key]);
    }
  });

  it('RED: a want page that fails part-way fails the want read: a short list is never returned', async () => {
    let page = 0;
    const wantPage = async () => {
      page += 1;
      if (page === 2) throw new Error('offline');
      return { wants: [want(`w${page}`)], next_cursor: 'more' };
    };
    const load = await readBoard(readers({ wantPage }), ME);
    expect(load.wants).toBeNull();
    expect(load.jobs).not.toBeNull();
  });

  it('a failed featured-order read leaves the wants themselves', async () => {
    const load = await readBoard(readers({ featuredWants: offline }), ME);
    expect(load.featuredWants).toBeNull();
    expect(load.wants).toEqual([want('w1')]);
  });
});

describe('applyBoardLoad — a failed read keeps what was shown and says it failed', () => {
  const loaded = applyBoardLoad(EMPTY_BOARD, OK, ME);

  it('a full load fills every list and reports nothing failed', () => {
    expect(loaded).toEqual({
      owner: ME,
      jobs: [job('j1')], featuredJobs: [slot('j1')],
      wants: [want('w1')], featuredWants: [slot('w1')],
      offers: [offer('o1')],
      myJobs: { posted: [job('mine')], assigned: [] },
      myWants: [want('my-want')],
      myOffers: [offer('my-offer')],
      failed: NONE_FAILED,
    } satisfies BoardState);
  });

  it('RED: every failed read is flagged, and its list keeps what was on screen', () => {
    const allFailed: BoardLoad = { jobs: null, wants: null, featuredWants: null, myJobs: null, myWants: null, offers: null, myOffers: null };
    const after = applyBoardLoad(loaded, allFailed, ME);
    expect(after.failed).toEqual({ jobs: true, wants: true, myJobs: true, myWants: true, offers: true, myOffers: true });
    expect({ ...after, failed: NONE_FAILED }).toEqual(loaded);
  });

  it('RED: each flag follows its own read and no other', () => {
    for (const key of ['jobs', 'wants', 'myJobs', 'myWants', 'offers', 'myOffers'] as const) {
      const after = applyBoardLoad(loaded, { ...OK, [key]: null }, ME);
      expect(after.failed).toEqual({ ...NONE_FAILED, [key]: true });
    }
  });

  it('a first load that fails settles the lists as empty, flagged, so the screen stops loading', () => {
    const after = applyBoardLoad(EMPTY_BOARD, { ...OK, jobs: null, wants: null, offers: null }, ME);
    expect(after.jobs).toEqual([]);
    expect(after.wants).toEqual([]);
    expect(after.offers).toEqual([]);
    expect(after.failed).toEqual({ ...NONE_FAILED, jobs: true, wants: true, offers: true });
  });

  it('RED: a retry that succeeds clears the flags', () => {
    const failed = applyBoardLoad(loaded, { ...OK, myJobs: null, offers: null }, ME);
    expect(failed.failed.myJobs).toBe(true);
    expect(applyBoardLoad(failed, OK, ME).failed).toEqual(NONE_FAILED);
  });

  it('a read that answers with nothing is an empty list, not a failure', () => {
    const after = applyBoardLoad(loaded, { ...OK, myJobs: { posted: [], assigned: [] }, myWants: [], myOffers: [], wants: [] }, ME);
    expect(after.myJobs).toEqual({ posted: [], assigned: [] });
    expect(after.myWants).toEqual([]);
    expect(after.myOffers).toEqual([]);
    expect(after.wants).toEqual([]);
    expect(after.failed).toEqual(NONE_FAILED);
  });

  it('without a wallet there are no own posts and no own-read failure', () => {
    const after = applyBoardLoad(loaded, { ...OK, myJobs: null, myWants: null, myOffers: null }, null);
    expect(after.myJobs).toEqual({ posted: [], assigned: [] });
    expect(after.myWants).toEqual([]);
    expect(after.myOffers).toEqual([]);
    expect(after.failed).toEqual(NONE_FAILED);
  });

  it('RED: another wallet\'s own posts are never kept as this wallet\'s when its own read fails', () => {
    const after = applyBoardLoad(loaded, { ...OK, myJobs: null, myWants: null, myOffers: null }, 'wallet_other');
    expect(after.owner).toBe('wallet_other');
    expect(after.myJobs).toEqual({ posted: [], assigned: [] });
    expect(after.myWants).toEqual([]);
    expect(after.myOffers).toEqual([]);
    expect(after.failed).toEqual({ ...NONE_FAILED, myJobs: true, myWants: true, myOffers: true });
  });
});

describe('boardFailed — a list is marked failed only by a read that feeds it', () => {
  const only = (key: keyof BoardFailures): BoardFailures => ({ ...NONE_FAILED, [key]: true });
  /** [read that failed, tab, filter] → whether that list on screen is missing something. */
  const table: Array<[keyof BoardFailures, 'hiring' | 'forHire', null | 'people' | 'agents' | 'mine', boolean]> = [
    ['jobs', 'hiring', null, true], ['jobs', 'hiring', 'people', true], ['jobs', 'hiring', 'agents', true],
    ['jobs', 'hiring', 'mine', false],      // Mine is the viewer's own jobs, not the public list
    ['wants', 'hiring', null, true], ['wants', 'hiring', 'people', true],
    ['wants', 'hiring', 'mine', false],     // Mine reads the viewer's own wants, not the public list
    ['myWants', 'hiring', 'mine', true],
    ['myWants', 'hiring', null, false], ['myWants', 'hiring', 'people', false],
    ['myJobs', 'hiring', 'mine', true],
    ['myJobs', 'hiring', null, false], ['myJobs', 'hiring', 'agents', false],
    ['offers', 'forHire', null, true], ['offers', 'forHire', 'people', true],
    ['offers', 'forHire', 'mine', false],   // Mine is the viewer's own offers read
    ['myOffers', 'forHire', 'mine', true],
    ['myOffers', 'forHire', null, false],
    // the other tab's reads never mark this tab
    ['offers', 'hiring', null, false], ['myOffers', 'hiring', 'mine', false],
    ['jobs', 'forHire', null, false], ['wants', 'forHire', 'mine', false], ['myJobs', 'forHire', 'mine', false],
    ['myWants', 'forHire', 'mine', false],
  ];

  it('follows the table, both ways', () => {
    for (const [key, tab, filter, expected] of table) {
      expect({ key, tab, filter, failed: boardFailed(only(key), tab, filter) }).toEqual({ key, tab, filter, failed: expected });
    }
    expect(table.filter((row) => row[3]).length).toBeGreaterThan(5);
    expect(table.filter((row) => !row[3]).length).toBeGreaterThan(5);
  });

  it('nothing failed marks nothing', () => {
    for (const tab of ['hiring', 'forHire'] as const) {
      for (const filter of [null, 'people', 'agents', 'mine'] as const) expect(boardFailed(NONE_FAILED, tab, filter)).toBe(false);
    }
  });
});
