/** What the Work board holds after a load, and what it says when a read fails. */
import { describe, it, expect, vi } from 'vitest';
import type { FeaturedSlot, HumanJob, MarketOffer, WantView } from './CommonsService';
import {
  applyBoardLoad, applyMoreWants, boardFailed, boardWants, EMPTY_BOARD, moreFailed, nearListEnd, nextCursor, NO_FAILURES,
  pagedListFor, readBoard, readMoreWants,
  type BoardFailures, type BoardLoad, type BoardReaders, type BoardState,
} from './workBoardState';

const job = (id: string): HumanJob => ({ job_id: id, status: 'open' } as HumanJob);
const want = (id: string): WantView => ({ want_id: id, status: 'open' } as WantView);
const offer = (id: string): MarketOffer => ({ offer_id: id, status: 'open' } as MarketOffer);
const slot = (id: string): FeaturedSlot => ({ target_id: id } as unknown as FeaturedSlot);

const ME = 'wallet_me';
const OK: BoardLoad = {
  jobs: { jobs: [job('j1')], featured: [slot('j1')] },
  wants: { wants: [want('w1')], next: null },
  featuredWants: { featured: [slot('w1')], wants: [] },
  myJobs: { posted: [job('mine')], assigned: [] },
  myWants: { wants: [want('my-want')], next: null },
  offers: [offer('o1')],
  myOffers: [offer('my-offer')],
};
const NONE_FAILED: BoardFailures = NO_FAILURES;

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

  it('RED: opening reads one page of open requests, and of the viewer\'s own, however many exist', async () => {
    let served = 0;
    const thousandPages = vi.fn(async () => { served += 1; return { wants: [want(`w${served}`)], next_cursor: `c${served}` }; });
    const myThousand = vi.fn(async () => ({ wants: [want('my-1')], next_cursor: 'm1' }));
    const load = await readBoard(readers({ wantPage: thousandPages, myWantPage: myThousand }), ME);
    expect(thousandPages).toHaveBeenCalledTimes(1);
    expect(myThousand).toHaveBeenCalledTimes(1);
    expect(load.wants).toEqual({ wants: [want('w1')], next: 'c1' });
    expect(load.myWants).toEqual({ wants: [want('my-1')], next: 'm1' });
  });

  it('a failed featured-order read leaves the wants themselves; a current relay\'s featured wants come along', async () => {
    const load = await readBoard(readers({ featuredWants: offline }), ME);
    expect(load.featuredWants).toBeNull();
    expect(load.wants).toEqual({ wants: [want('w1')], next: null });
    const closed = { want_id: 'old-closed', status: 'cancelled' } as WantView;
    const withViews = await readBoard(readers({ featuredWants: async () => ({ featured: [slot('old')], wants: [want('old'), closed] }) }), ME);
    expect(withViews.featuredWants).toEqual({ featured: [slot('old')], wants: [want('old')] });
  });
});

describe('applyBoardLoad — a failed read keeps what was shown and says it failed', () => {
  const loaded = applyBoardLoad(EMPTY_BOARD, OK, ME);

  it('a full load fills every list and reports nothing failed', () => {
    expect(loaded).toEqual({
      owner: ME,
      jobs: [job('j1')], featuredJobs: [slot('j1')],
      wants: [want('w1')], wantsNext: null, wantPages: 1, featuredWants: [slot('w1')], featuredWantViews: [],
      offers: [offer('o1')],
      myJobs: { posted: [job('mine')], assigned: [] },
      myWants: [want('my-want')], myWantsNext: null, myWantPages: 1,
      myOffers: [offer('my-offer')],
      failed: NONE_FAILED,
    } satisfies BoardState);
  });

  it('RED: every failed read is flagged, and its list keeps what was on screen', () => {
    const allFailed: BoardLoad = { jobs: null, wants: null, featuredWants: null, myJobs: null, myWants: null, offers: null, myOffers: null };
    const after = applyBoardLoad(loaded, allFailed, ME);
    expect(after.failed).toEqual({ ...NONE_FAILED, jobs: true, wants: true, myJobs: true, myWants: true, offers: true, myOffers: true });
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
    const after = applyBoardLoad(loaded, { ...OK, myJobs: { posted: [], assigned: [] }, myWants: { wants: [], next: null }, myOffers: [], wants: { wants: [], next: null } }, ME);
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

describe('open requests a page at a time', () => {
  const page = (ids: string[], next: string | null) => ({ wants: ids.map(want), next });
  const opened = applyBoardLoad(EMPTY_BOARD, { ...OK, wants: page(['w1', 'w2'], 'c1'), myWants: page(['m1'], 'mc1') }, ME);
  const ids = (list: readonly WantView[] | null) => (list ?? []).map((w) => w.want_id);

  it('scrolling on reads the next page and adds it below; the list ends where the relay says', () => {
    const two = applyMoreWants(opened, 'wants', 'c1', page(['w3', 'w2'], 'c2'), ME);
    expect(ids(two.wants)).toEqual(['w1', 'w2', 'w3']);
    expect(nextCursor(two, 'wants')).toBe('c2');
    const end = applyMoreWants(two, 'wants', 'c2', page(['w4'], null), ME);
    expect(ids(end.wants)).toEqual(['w1', 'w2', 'w3', 'w4']);
    expect(nextCursor(end, 'wants')).toBeNull();
    expect(end.wantPages).toBe(3);
    const mine = applyMoreWants(opened, 'myWants', 'mc1', page(['m2'], null), ME);
    expect(ids(mine.myWants)).toEqual(['m1', 'm2']);
    expect(ids(mine.wants)).toEqual(['w1', 'w2']);
  });

  it('RED: a long list never reads as failed; only a page that did not load says so, with its cursor kept for a retry', () => {
    let state = opened;
    for (let i = 1; i <= 40; i += 1) state = applyMoreWants(state, 'wants', `c${i}`, page([`p${i}`], `c${i + 1}`), ME);
    expect(state.wants).toHaveLength(42);
    expect(boardFailed(state.failed, 'hiring', null)).toBe(false);
    expect(moreFailed(state.failed, 'wants')).toBe(false);
    const failedMore = applyMoreWants(state, 'wants', 'c41', null, ME);
    expect(moreFailed(failedMore.failed, 'wants')).toBe(true);
    expect(boardFailed(failedMore.failed, 'hiring', null)).toBe(false);
    expect(failedMore.wants).toBe(state.wants);
    expect(nextCursor(failedMore, 'wants')).toBe('c41');
    const retried = applyMoreWants(failedMore, 'wants', 'c41', page(['p41'], null), ME);
    expect(moreFailed(retried.failed, 'wants')).toBe(false);
    expect(retried.wants).toHaveLength(43);
  });

  it('RED: a page that no longer follows on is dropped (a load started over, or the wallet changed)', () => {
    expect(applyMoreWants(opened, 'wants', 'stale', page(['x'], 'c9'), ME)).toBe(opened);
    expect(applyMoreWants(opened, 'myWants', 'mc1', page(['x'], null), 'wallet_other')).toBe(opened);
  });

  it('RED: a load starts the list over from its first page, so a request that closed since is never shown as open', () => {
    const scrolled = applyMoreWants(opened, 'wants', 'c1', page(['w3'], 'c2'), ME);
    const mineScrolled = applyMoreWants(scrolled, 'myWants', 'mc1', page(['m2'], null), ME);
    expect(ids(mineScrolled.wants)).toEqual(['w1', 'w2', 'w3']);
    // w1 and m1 closed while the person was away; the new first pages no longer hold them
    const back = applyBoardLoad(mineScrolled, { ...OK, wants: page(['w2', 'w3'], 'c1'), myWants: page(['m2'], null) }, ME);
    expect(ids(back.wants)).toEqual(['w2', 'w3']);
    expect(ids(back.myWants)).toEqual(['m2']);
    expect(nextCursor(back, 'wants')).toBe('c1');
    expect(back.wantPages).toBe(1);
    expect(back.myWantPages).toBe(1);
  });

  it('RED: a featured request from an earlier load is not kept when this load\'s featured read fails', () => {
    const withBoost = applyBoardLoad(EMPTY_BOARD, { ...OK, wants: page(['w1'], null), featuredWants: { featured: [slot('old')], wants: [want('old')] } }, ME);
    expect(ids(boardWants(withBoost))).toEqual(['old', 'w1']);
    const featuredFailed = applyBoardLoad(withBoost, { ...OK, wants: page(['w1'], null), featuredWants: null }, ME);
    expect(ids(boardWants(featuredFailed))).toEqual(['w1']);
  });

  it('a boosted request shows wherever its page is, once', () => {
    const withBoost = applyBoardLoad(EMPTY_BOARD, { ...OK, wants: page(['w1', 'w2'], 'c1'), featuredWants: { featured: [slot('old')], wants: [want('old'), want('w2')] } }, ME);
    expect(ids(boardWants(withBoost))).toEqual(['old', 'w2', 'w1']);
    expect(boardWants(EMPTY_BOARD)).toBeNull();
  });

  it('readMoreWants reads one page from the cursor; a failed read is null', async () => {
    const wantPage = vi.fn(async (q: Record<string, string>) => ({ wants: [want(`after-${q.cursor}`)], next_cursor: null }));
    expect(await readMoreWants(readers({ wantPage }), 'wants', 'c1')).toEqual({ wants: [want('after-c1')], next: null });
    expect(wantPage).toHaveBeenCalledTimes(1);
    expect(await readMoreWants(readers({ myWantPage: offline }), 'myWants', 'mc1')).toBeNull();
  });

  it('Hiring is paged (the public list, or Mine\'s own); For hire is not', () => {
    expect(pagedListFor('hiring', null)).toBe('wants');
    expect(pagedListFor('hiring', 'people')).toBe('wants');
    expect(pagedListFor('hiring', 'mine')).toBe('myWants');
    expect(pagedListFor('forHire', null)).toBeNull();
  });

  it('the next page is read near the end of the list, not before; an unmeasured view reads nothing', () => {
    expect(nearListEnd({ viewportHeight: 800, offsetY: 0, contentHeight: 5000 })).toBe(false);
    expect(nearListEnd({ viewportHeight: 800, offsetY: 3700, contentHeight: 5000 })).toBe(true);
    expect(nearListEnd({ viewportHeight: 800, offsetY: 0, contentHeight: 900 })).toBe(true);
    expect(nearListEnd({ viewportHeight: 0, offsetY: 0, contentHeight: 900 })).toBe(false);
  });
});
