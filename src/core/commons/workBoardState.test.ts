/** What the Work board holds after a load, and what it says when a read fails. */
import { describe, it, expect, vi } from 'vitest';
import type { FeaturedSlot, HumanJob, MarketOffer, WantView } from './CommonsService';
import {
  applyBoardLoad, applyMore, boardFailed, boardWants, EMPTY_BOARD, moreFailed, nearListEnd, nextCursor, NO_FAILURES,
  pagedListsFor, readBoard, readMore,
  type AnyPage, type BoardFailures, type BoardLoad, type BoardReaders, type BoardState, type PagedList,
} from './workBoardState';

const job = (id: string): HumanJob => ({ job_id: id, status: 'open' } as HumanJob);
const want = (id: string): WantView => ({ want_id: id, status: 'open' } as WantView);
const offer = (id: string): MarketOffer => ({ offer_id: id, status: 'open' } as MarketOffer);
const slot = (id: string): FeaturedSlot => ({ target_id: id } as unknown as FeaturedSlot);

const ME = 'wallet_me';
const OK: BoardLoad = {
  jobs: { jobs: [job('j1')], featured: [slot('j1')], next: null },
  wants: { wants: [want('w1')], next: null },
  featuredWants: { featured: [slot('w1')], wants: [] },
  myJobs: { posted: [job('mine')], assigned: [] },
  myWants: { wants: [want('my-want')], next: null },
  offers: { items: [offer('o1')], next: null },
  myOffers: { items: [offer('my-offer')], next: null },
};
const NONE_FAILED: BoardFailures = NO_FAILURES;

function readers(over: Partial<BoardReaders> = {}): BoardReaders {
  return {
    jobPage: async () => ({ jobs: [job('j1')], featured: [slot('j1')], next_cursor: null }),
    wantPage: async () => ({ wants: [want('w1')], next_cursor: null }),
    featuredWants: async () => ({ featured: [slot('w1')] }),
    myJobs: async () => ({ posted: [job('mine')], assigned: [] }),
    myWantPage: async () => ({ wants: [want('my-want')], next_cursor: null }),
    offerPage: async () => ({ offers: [offer('o1')], next_cursor: null }),
    myOfferPage: async () => ({ offers: [offer('my-offer')], next_cursor: null }),
    ...over,
  };
}
const offline = async (): Promise<never> => { throw new Error('offline'); };

describe('readBoard — each read settles on its own', () => {
  it('reads everything for a signed-in viewer, and asks for their own offers by wallet', async () => {
    const myOfferPage = vi.fn(async () => ({ offers: [offer('my-offer')], next_cursor: null }));
    expect(await readBoard(readers({ myOfferPage }), ME)).toEqual(OK);
    expect(myOfferPage).toHaveBeenCalledWith(ME, null);
  });

  it('makes no own-post reads without a wallet', async () => {
    const myJobs = vi.fn(readers().myJobs);
    const myWantPage = vi.fn(readers().myWantPage);
    const myOfferPage = vi.fn(readers().myOfferPage);
    const load = await readBoard(readers({ myJobs, myWantPage, myOfferPage }), null);
    expect(load.myJobs).toBeNull();
    expect(load.myWants).toBeNull();
    expect(load.myOffers).toBeNull();
    expect(myJobs).not.toHaveBeenCalled();
    expect(myWantPage).not.toHaveBeenCalled();
    expect(myOfferPage).not.toHaveBeenCalled();
  });

  it('RED: one failed read answers null for that list only, and is reported', async () => {
    const readerOf = { jobs: 'jobPage', myJobs: 'myJobs', myWants: 'myWantPage', offers: 'offerPage', myOffers: 'myOfferPage' } as const;
    for (const key of ['jobs', 'myJobs', 'myWants', 'offers', 'myOffers'] as const) {
      const reported: string[] = [];
      const load = await readBoard(readers({ [readerOf[key]]: offline }), ME, (read) => reported.push(read));
      expect(load[key]).toBeNull();
      expect(Object.entries(load).filter(([, value]) => value === null).map(([name]) => name)).toEqual([key]);
      expect(reported).toEqual([key]);
    }
  });

  it('RED: opening reads one page of open jobs, requests and offers, and of the viewer\'s own, however many exist', async () => {
    let served = 0;
    const thousandPages = vi.fn(async () => { served += 1; return { wants: [want(`w${served}`)], next_cursor: `c${served}` }; });
    const myThousand = vi.fn(async () => ({ wants: [want('my-1')], next_cursor: 'm1' }));
    const jobPage = vi.fn(async () => ({ jobs: [job('j1')], featured: [], next_cursor: 'jc1' }));
    const offerPage = vi.fn(async () => ({ offers: [offer('o1')], next_cursor: 'oc1' }));
    const myOfferPage = vi.fn(async () => ({ offers: [offer('mo1')], next_cursor: 'moc1' }));
    const load = await readBoard(readers({ wantPage: thousandPages, myWantPage: myThousand, jobPage, offerPage, myOfferPage }), ME);
    for (const read of [thousandPages, myThousand, jobPage, offerPage, myOfferPage]) expect(read).toHaveBeenCalledTimes(1);
    expect(load.wants).toEqual({ wants: [want('w1')], next: 'c1' });
    expect(load.myWants).toEqual({ wants: [want('my-1')], next: 'm1' });
    expect(load.jobs).toEqual({ jobs: [job('j1')], featured: [], next: 'jc1' });
    expect(load.offers).toEqual({ items: [offer('o1')], next: 'oc1' });
    expect(load.myOffers).toEqual({ items: [offer('mo1')], next: 'moc1' });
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
      wants: [want('w1')], featuredWants: [slot('w1')], featuredWantViews: [],
      offers: [offer('o1')],
      myJobs: { posted: [job('mine')], assigned: [] },
      myWants: [want('my-want')],
      myOffers: [offer('my-offer')],
      next: { jobs: null, wants: null, myWants: null, offers: null, myOffers: null },
      pages: { jobs: 1, wants: 1, myWants: 1, offers: 1, myOffers: 1 },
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
    const after = applyBoardLoad(loaded, { ...OK, myJobs: { posted: [], assigned: [] }, myWants: { wants: [], next: null }, myOffers: { items: [], next: null }, wants: { wants: [], next: null } }, ME);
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

describe('open jobs, requests and offers a page at a time', () => {
  const page = (ids: string[], next: string | null) => ({ wants: ids.map(want), next });
  const items = <T>(list: T[], next: string | null): AnyPage => ({ items: list, next } as AnyPage);
  const wantPg = (ids: string[], next: string | null) => items(ids.map(want), next);
  const opened = applyBoardLoad(EMPTY_BOARD, {
    ...OK,
    jobs: { jobs: [job('j1')], featured: [], next: 'jc1' },
    wants: page(['w1', 'w2'], 'c1'),
    myWants: page(['m1'], 'mc1'),
    offers: { items: [offer('o1')], next: 'oc1' },
    myOffers: { items: [offer('mo1')], next: 'moc1' },
  }, ME);
  const ids = (list: readonly WantView[] | null) => (list ?? []).map((w) => w.want_id);

  it('scrolling on reads the next page and adds it below; the list ends where the relay says', () => {
    const two = applyMore(opened, 'wants', 'c1', wantPg(['w3', 'w2'], 'c2'), ME);
    expect(ids(two.wants)).toEqual(['w1', 'w2', 'w3']);
    expect(nextCursor(two, 'wants')).toBe('c2');
    const end = applyMore(two, 'wants', 'c2', wantPg(['w4'], null), ME);
    expect(ids(end.wants)).toEqual(['w1', 'w2', 'w3', 'w4']);
    expect(nextCursor(end, 'wants')).toBeNull();
    expect(end.pages.wants).toBe(3);
    const mine = applyMore(opened, 'myWants', 'mc1', wantPg(['m2'], null), ME);
    expect(ids(mine.myWants)).toEqual(['m1', 'm2']);
    expect(ids(mine.wants)).toEqual(['w1', 'w2']);
  });

  it('RED: every open job and offer past the first page is reached by scrolling, each once', () => {
    let state = opened;
    for (let i = 1; i <= 12; i += 1) {
      state = applyMore(state, 'jobs', `jc${i}`, items(Array.from({ length: 50 }, (_, k) => job(`j${i}-${k}`)), i < 12 ? `jc${i + 1}` : null), ME);
      state = applyMore(state, 'offers', `oc${i}`, items(Array.from({ length: 50 }, (_, k) => offer(`o${i}-${k}`)), i < 12 ? `oc${i + 1}` : null), ME);
    }
    // 601 jobs and 601 offers: past both the 50 and the 500 a single read once stopped at.
    expect(state.jobs).toHaveLength(601);
    expect(state.offers).toHaveLength(601);
    expect(nextCursor(state, 'jobs')).toBeNull();
    expect(nextCursor(state, 'offers')).toBeNull();
    const again = applyMore(state, 'jobs', 'jc12', items([job('j1')], null), ME);
    expect(again).toBe(state);
    const mineOffers = applyMore(opened, 'myOffers', 'moc1', items([offer('mo2'), offer('mo1')], null), ME);
    expect(mineOffers.myOffers.map((o) => o.offer_id)).toEqual(['mo1', 'mo2']);
  });

  it('RED: a long list never reads as failed; only a page that did not load says so, with its cursor kept for a retry', () => {
    let state = opened;
    for (let i = 1; i <= 40; i += 1) state = applyMore(state, 'wants', `c${i}`, wantPg([`p${i}`], `c${i + 1}`), ME);
    expect(state.wants).toHaveLength(42);
    expect(boardFailed(state.failed, 'hiring', null)).toBe(false);
    expect(moreFailed(state.failed, 'wants')).toBe(false);
    const failedMore = applyMore(state, 'wants', 'c41', null, ME);
    expect(moreFailed(failedMore.failed, 'wants')).toBe(true);
    expect(moreFailed(failedMore.failed, 'jobs')).toBe(false);
    expect(boardFailed(failedMore.failed, 'hiring', null)).toBe(false);
    expect(failedMore.wants).toBe(state.wants);
    expect(nextCursor(failedMore, 'wants')).toBe('c41');
    const retried = applyMore(failedMore, 'wants', 'c41', wantPg(['p41'], null), ME);
    expect(moreFailed(retried.failed, 'wants')).toBe(false);
    expect(retried.wants).toHaveLength(43);
    const offersFailed = applyMore(opened, 'offers', 'oc1', null, ME);
    expect(moreFailed(offersFailed.failed, 'offers')).toBe(true);
    expect(nextCursor(offersFailed, 'offers')).toBe('oc1');
  });

  it('RED: a page that no longer follows on is dropped (a load started over, or the wallet changed)', () => {
    expect(applyMore(opened, 'wants', 'stale', wantPg(['x'], 'c9'), ME)).toBe(opened);
    expect(applyMore(opened, 'jobs', 'stale', items([job('x')], null), ME)).toBe(opened);
    expect(applyMore(opened, 'myWants', 'mc1', wantPg(['x'], null), 'wallet_other')).toBe(opened);
    expect(applyMore(opened, 'myOffers', 'moc1', items([offer('x')], null), 'wallet_other')).toBe(opened);
  });

  it('RED: a load starts each list over from its first page, so an item that closed since is never shown as open', () => {
    const scrolled = applyMore(opened, 'wants', 'c1', wantPg(['w3'], 'c2'), ME);
    const mineScrolled = applyMore(scrolled, 'myWants', 'mc1', wantPg(['m2'], null), ME);
    const jobsScrolled = applyMore(mineScrolled, 'jobs', 'jc1', items([job('j2')], 'jc2'), ME);
    expect(ids(jobsScrolled.wants)).toEqual(['w1', 'w2', 'w3']);
    // w1, m1 and j1 closed while the person was away; the new first pages no longer hold them
    const back = applyBoardLoad(jobsScrolled, {
      ...OK, wants: page(['w2', 'w3'], 'c1'), myWants: page(['m2'], null), jobs: { jobs: [job('j2')], featured: [], next: null },
    }, ME);
    expect(ids(back.wants)).toEqual(['w2', 'w3']);
    expect(ids(back.myWants)).toEqual(['m2']);
    expect(back.jobs).toEqual([job('j2')]);
    expect(nextCursor(back, 'wants')).toBe('c1');
    expect(back.pages).toEqual({ jobs: 1, wants: 1, myWants: 1, offers: 1, myOffers: 1 });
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

  it('readMore reads one page of the list from the cursor; a failed or repeating read is null', async () => {
    const wantPage = vi.fn(async (q: Record<string, string>) => ({ wants: [want(`after-${q.cursor}`)], next_cursor: null }));
    expect(await readMore(readers({ wantPage }), 'wants', 'c1', ME)).toEqual({ items: [want('after-c1')], next: null });
    expect(wantPage).toHaveBeenCalledTimes(1);
    const jobPage = vi.fn(async (cursor: string | null) => ({ jobs: [job(`after-${cursor}`)], featured: [], next_cursor: 'jc2' }));
    expect(await readMore(readers({ jobPage }), 'jobs', 'jc1', ME)).toEqual({ items: [job('after-jc1')], next: 'jc2' });
    const myOfferPage = vi.fn(async (_me: string, cursor: string | null) => ({ offers: [offer(`after-${cursor}`)], next_cursor: null }));
    expect(await readMore(readers({ myOfferPage }), 'myOffers', 'moc1', ME)).toEqual({ items: [offer('after-moc1')], next: null });
    expect(myOfferPage).toHaveBeenCalledWith(ME, 'moc1');
    expect(await readMore(readers({ myWantPage: offline }), 'myWants', 'mc1', ME)).toBeNull();
    expect(await readMore(readers({ offerPage: async () => ({ offers: [], next_cursor: 'oc1' }) }), 'offers', 'oc1', ME)).toBeNull();
  });

  it('every list on screen is paged: Hiring\'s jobs and requests (or Mine\'s own requests), For hire\'s offers (or Mine\'s own)', () => {
    const expected: Array<[Parameters<typeof pagedListsFor>[0], Parameters<typeof pagedListsFor>[1], PagedList[]]> = [
      ['hiring', null, ['jobs', 'wants']], ['hiring', 'people', ['jobs', 'wants']], ['hiring', 'mine', ['myWants']],
      ['forHire', null, ['offers']], ['forHire', 'agents', ['offers']], ['forHire', 'mine', ['myOffers']],
    ];
    for (const [tab, filter, lists] of expected) expect(pagedListsFor(tab, filter)).toEqual(lists);
  });

  it('the next page is read near the end of the list, not before; an unmeasured view reads nothing', () => {
    expect(nearListEnd({ viewportHeight: 800, offsetY: 0, contentHeight: 5000 })).toBe(false);
    expect(nearListEnd({ viewportHeight: 800, offsetY: 3700, contentHeight: 5000 })).toBe(true);
    expect(nearListEnd({ viewportHeight: 800, offsetY: 0, contentHeight: 900 })).toBe(true);
    expect(nearListEnd({ viewportHeight: 0, offsetY: 0, contentHeight: 900 })).toBe(false);
  });
});
