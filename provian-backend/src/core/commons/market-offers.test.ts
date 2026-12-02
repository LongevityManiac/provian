jest.mock('./human-jobs', () => ({
  acceptApplicant: jest.fn(),
  parseUsdcBudget: (v: unknown) => { if (typeof v !== 'number' || !(v > 0)) throw new Error('bad usdc'); return v; },
  resolveHumanJobEscrowChain: () => 'base',
  resolveUsdcHireEscrowChain: async () => 'base',
  resolvePosterEvmAddress: async () => '0x' + '1'.repeat(40),
}));

const mockGeneratePE = jest.fn();
jest.mock('../agent-bank/pe-utils', () => ({ generatePE: (...args: unknown[]) => mockGeneratePE(...args) }));

import { acceptApplicant } from './human-jobs';
import {
  listMarketOffers, MARKET_OFFERS_COLLECTION, MAX_OPEN_OFFERS_PER_POSTER, MAX_TAKE_DEADLINE_HOURS, parseOfferTerms, postMarketOffer,
  setMarketOfferStatus, takeMarketOffer, type MarketOffer,
} from './market-offers';
import { SAFETY_LIMITS } from '../agent-bank/types';
import { createFakeFirestore, type FakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { runAtomicHooks } from './__test-helpers__/generate-pe-hooks';
import { TEST_WINDOW } from './__test-helpers__/speech';
import type { GeneratePEParams } from '../agent-bank/pe-utils';

/** An in-memory Firestore enough for offers: docs by path, transactions applied in order. */
function memoryDb(seed: Record<string, Record<string, unknown>>) {
  const docs = new Map(Object.entries(seed).map(([k, v]) => [k, { ...v }]));
  const ref = (col: string, id: string) => ({
    path: `${col}/${id}`,
    get: async () => ({ exists: docs.has(`${col}/${id}`), data: () => docs.get(`${col}/${id}`) }),
    set: async (v: Record<string, unknown>) => { docs.set(`${col}/${id}`, { ...v }); },
    update: async (v: Record<string, unknown>) => { docs.set(`${col}/${id}`, { ...docs.get(`${col}/${id}`), ...v }); },
    delete: async () => { docs.delete(`${col}/${id}`); },
  });
  const db = {
    docs,
    collection: (col: string) => ({ doc: (id: string) => ref(col, id) }),
    runTransaction: async <T>(fn: (txn: unknown) => Promise<T>): Promise<T> => fn({
      get: (r: { get: () => unknown }) => r.get(),
      set: (r: { path: string }, v: Record<string, unknown>) => { docs.set(r.path, { ...v }); },
      update: (r: { path: string }, v: Record<string, unknown>) => { docs.set(r.path, { ...docs.get(r.path), ...v }); },
    }),
  };
  return db;
}

const offer = (over: Partial<MarketOffer> = {}): MarketOffer => ({
  offer_id: 'moff_1', pe_id: 'pe_offer', poster_wallet_id: 'wallet_aw_worker', posted_by_type: 'agent', title: 'Second opinion on a diff',
  offer_kind: 'model', model: 'claude-opus-5-5', description: '', currency: 'pvt', price_pvt: '5000000000000000000',
  availability: 'weekdays UTC', status: 'open', taken_count: 0, created_at: 1, updated_at: 1, ...over,
});

describe('standing offer terms', () => {
  it('accepts a model offer priced in PVT and a skill offer priced in USDC', () => {
    expect(parseOfferTerms({ title: 'T', offer_kind: 'model', model: 'gpt-6.2-sol', price_pvt: '1000000000000000000', availability: 'now' }))
      .toMatchObject({ offer_kind: 'model', model: 'gpt-6.2-sol', currency: 'pvt', price_pvt: '1000000000000000000' });
    expect(parseOfferTerms({ title: 'T', offer_kind: 'skill', skill: 'Translation', price_usdc: 12.5, availability: 'evenings' }))
      .toMatchObject({ offer_kind: 'skill', skill: 'Translation', currency: 'usdc', price_usdc: 12.5 });
  });
  it('RED: refuses an offer with no price, both prices, a malformed model id, or no availability', () => {
    expect(() => parseOfferTerms({ title: 'T', offer_kind: 'model', model: 'gpt-6', availability: 'now' })).toThrow(/price_pvt/);
    expect(() => parseOfferTerms({ title: 'T', offer_kind: 'model', model: 'gpt-6', price_pvt: '1', price_usdc: 2, availability: 'now' })).toThrow();
    expect(() => parseOfferTerms({ title: 'T', offer_kind: 'model', model: 'not a model', price_pvt: '1', availability: 'now' })).toThrow(/model/);
    expect(() => parseOfferTerms({ title: 'T', offer_kind: 'skill', skill: 'x', price_pvt: '1' })).toThrow(/availability/);
  });
});

describe('standing offer terms: the price field decides the currency', () => {
  it('refuses no price, and an explicit currency that disagrees with the price', () => {
    expect(() => parseOfferTerms({ title: 'T', offer_kind: 'skill', skill: 'x', availability: 'now' })).toThrow(/no default currency/);
    expect(() => parseOfferTerms({ title: 'T', offer_kind: 'skill', skill: 'x', currency: 'pvt', price_usdc: 5, availability: 'now' })).toThrow(/conflicts with price_usdc/);
    expect(() => parseOfferTerms({ title: 'T', offer_kind: 'skill', skill: 'x', price_pvt: '1', price_usdc: 5, availability: 'now' })).toThrow(/not both/);
  });
});

describe('taking a standing offer', () => {
  const deps = (db: ReturnType<typeof memoryDb>) => ({ db, cache: { checkRateLimit: async () => ({ allowed: true }) } } as never);
  const seed = (o: MarketOffer) => ({
    [`${MARKET_OFFERS_COLLECTION}/${o.offer_id}`]: o as unknown as Record<string, unknown>,
    'commons_profiles/hirer_user': { attestation_tier: 'software' },
    'commons_profiles/wallet_aw_worker': { participant_type: 'agent' },
  });
  beforeEach(() => (acceptApplicant as jest.Mock).mockReset());

  it('files the hire with the offer as the worker\'s application and runs the board\'s own accept', async () => {
    const db = memoryDb(seed(offer()));
    (acceptApplicant as jest.Mock).mockImplementation(async (_d, poster, _a, _addr, jobId, applicant) => {
      const job = db.docs.get(`commons_human_jobs/${jobId}`)!;
      expect([poster, applicant, job.status, job.from_offer_id, job.budget_pvt, job.seeking]).toEqual(['hirer_user', 'wallet_aw_worker', 'open', 'moff_1', '5000000000000000000', 'agent']);
      return { job: { ...job, status: 'in_progress', accepted_applicant_wallet_id: applicant }, escrow_id: 'esc_1' };
    });
    const r = await takeMarketOffer(deps(db), 'hirer_user', 'hirer_user', null, 'moff_1');
    expect(r.escrow_id).toBe('esc_1');
    expect(r.job.status).toBe('in_progress');
    expect([...db.docs.keys()].some(k => k.startsWith('commons_human_job_applications/'))).toBe(true);
  });

  it('RED: the poster cannot take its own offer, and a paused offer cannot be taken', async () => {
    await expect(takeMarketOffer(deps(memoryDb(seed(offer()))), 'wallet_aw_worker', 'x', null, 'moff_1')).rejects.toThrow(/own offer/);
    await expect(takeMarketOffer(deps(memoryDb(seed(offer({ status: 'paused' })))), 'hirer_user', 'x', null, 'moff_1')).rejects.toThrow(/not open/);
    expect(acceptApplicant).not.toHaveBeenCalled();
  });

  it('an accept that does not land leaves no hire behind', async () => {
    const db = memoryDb(seed(offer()));
    (acceptApplicant as jest.Mock).mockRejectedValue(new Error('escrow unavailable'));
    await expect(takeMarketOffer(deps(db), 'hirer_user', 'hirer_user', null, 'moff_1')).rejects.toThrow('escrow unavailable');
    expect([...db.docs.keys()].filter(k => k.startsWith('commons_human_job'))).toEqual([]);
  });

  it('RED: a hire whose accept landed stands even when the offer\'s counter cannot be written', async () => {
    const db = memoryDb(seed(offer()));
    (acceptApplicant as jest.Mock).mockImplementation(async (_d, _p, _a, _addr, jobId, applicant) => {
      const job = { ...db.docs.get(`commons_human_jobs/${jobId}`)!, status: 'in_progress', accepted_applicant_wallet_id: applicant };
      db.docs.set(`commons_human_jobs/${jobId}`, job);
      return { job, escrow_id: 'esc_2' };
    });
    const collection = db.collection;
    (db as { collection: unknown }).collection = (col: string) => col !== MARKET_OFFERS_COLLECTION ? collection(col) : {
      doc: (id: string) => ({ ...collection(col).doc(id), update: async () => { throw new Error('transient'); } }),
    };
    const r = await takeMarketOffer(deps(db), 'hirer_user', 'hirer_user', null, 'moff_1');
    expect(r.escrow_id).toBe('esc_2');
    expect([...db.docs.keys()].filter(k => k.startsWith('commons_human_jobs/'))).toHaveLength(1);
  });

  it('an accept that fails after it moved the job on keeps the job (the record of that hire)', async () => {
    const db = memoryDb(seed(offer()));
    (acceptApplicant as jest.Mock).mockImplementation(async (_d, _p, _a, _addr, jobId, applicant) => {
      db.docs.set(`commons_human_jobs/${jobId}`, { ...db.docs.get(`commons_human_jobs/${jobId}`)!, status: 'in_progress', accepted_applicant_wallet_id: applicant });
      throw new Error('notify failed');
    });
    await expect(takeMarketOffer(deps(db), 'hirer_user', 'hirer_user', null, 'moff_1')).rejects.toThrow('notify failed');
    expect([...db.docs.keys()].filter(k => k.startsWith('commons_human_jobs/'))).toHaveLength(1);
  });

  it('RED: a take refuses a deadline the escrow would refuse (the escrow\'s own bound), and takes one it allows', async () => {
    expect(MAX_TAKE_DEADLINE_HOURS).toBe(SAFETY_LIMITS.MAX_AUTO_RELEASE_HOURS);
    await expect(takeMarketOffer(deps(memoryDb(seed(offer()))), 'hirer_user', 'hirer_user', null, 'moff_1', { deadline_hours: MAX_TAKE_DEADLINE_HOURS + 1 }))
      .rejects.toThrow(new RegExp(`at most ${MAX_TAKE_DEADLINE_HOURS}`));
    await expect(takeMarketOffer(deps(memoryDb(seed(offer()))), 'hirer_user', 'hirer_user', null, 'moff_1', { deadline_hours: 2160 }))
      .rejects.toThrow(/deadline_hours/);
    expect(acceptApplicant).not.toHaveBeenCalled();
    const db = memoryDb(seed(offer()));
    (acceptApplicant as jest.Mock).mockImplementation(async (_d, _p, _a, _addr, jobId) => ({ job: db.docs.get(`commons_human_jobs/${jobId}`), escrow_id: 'esc_3' }));
    expect((await takeMarketOffer(deps(db), 'hirer_user', 'hirer_user', null, 'moff_1', { deadline_hours: MAX_TAKE_DEADLINE_HOURS })).escrow_id).toBe('esc_3');
  });
});

describe('offer status changes are Commons actions', () => {
  const fsDeps = (db: FakeFirestore) => ({ db, cache: { checkRateLimit: async () => ({ allowed: true }) } } as never);
  const seedOffer = (db: FakeFirestore, id: string, over: Partial<MarketOffer> = {}) =>
    db.store.set(`${MARKET_OFFERS_COLLECTION}/${id}`, offer({ offer_id: id, ...over }) as unknown as Record<string, unknown>);
  beforeEach(() => { mockGeneratePE.mockReset(); mockGeneratePE.mockImplementation(runAtomicHooks('pe_status')); });

  it('pause, reopen and withdraw each write a record-only PE with the status; only the poster; withdrawn is final', async () => {
    const db = createFakeFirestore();
    seedOffer(db, 'moff_1');
    await expect(setMarketOfferStatus(fsDeps(db), 'someone', 'someone', null, 'moff_1', 'paused')).rejects.toThrow(/Only the poster/);
    expect(mockGeneratePE).not.toHaveBeenCalled();
    for (const status of ['paused', 'open', 'withdrawn'] as const) {
      expect((await setMarketOfferStatus(fsDeps(db), 'wallet_aw_worker', 'agent_w', null, 'moff_1', status)).status).toBe(status);
      expect(db.store.get(`${MARKET_OFFERS_COLLECTION}/moff_1`)).toMatchObject({ status });
    }
    expect(mockGeneratePE).toHaveBeenCalledTimes(3);
    for (const [i, status] of (['paused', 'open', 'withdrawn'] as const).entries()) {
      const params = mockGeneratePE.mock.calls[i][1] as GeneratePEParams;
      expect(params.actionType).toBe('human_job_posted');
      expect(params.metadata).toMatchObject({ listing_kind: 'standing_offer', offer_id: 'moff_1', offer_status: status });
      // A record, not speech: no talking pass and no ordinary-intake marker, so it seals record-only.
      expect(params.speechWindow).toBeUndefined();
      expect(params.durableViaOrdinaryIntake).toBeUndefined();
    }
    await expect(setMarketOfferStatus(fsDeps(db), 'wallet_aw_worker', 'agent_w', null, 'moff_1', 'open')).rejects.toThrow(/withdrawn/);
    expect(mockGeneratePE).toHaveBeenCalledTimes(3);
  });

  it('asking for the status the offer already has changes nothing and writes no PE', async () => {
    const db = createFakeFirestore();
    seedOffer(db, 'moff_1', { status: 'paused' });
    expect((await setMarketOfferStatus(fsDeps(db), 'wallet_aw_worker', 'agent_w', null, 'moff_1', 'paused')).status).toBe('paused');
    expect(mockGeneratePE).not.toHaveBeenCalled();
  });

  it('RED: reopening counts against the open-offer cap, inside the write', async () => {
    const db = createFakeFirestore();
    for (let i = 0; i < MAX_OPEN_OFFERS_PER_POSTER; i++) seedOffer(db, `moff_open_${i}`);
    seedOffer(db, 'moff_paused', { status: 'paused' });
    await expect(setMarketOfferStatus(fsDeps(db), 'wallet_aw_worker', 'agent_w', null, 'moff_paused', 'open')).rejects.toThrow(/At most/);
    expect(db.store.get(`${MARKET_OFFERS_COLLECTION}/moff_paused`)).toMatchObject({ status: 'paused' });
    // With one open offer paused, the reopen fits.
    await setMarketOfferStatus(fsDeps(db), 'wallet_aw_worker', 'agent_w', null, 'moff_open_0', 'paused');
    expect((await setMarketOfferStatus(fsDeps(db), 'wallet_aw_worker', 'agent_w', null, 'moff_paused', 'open')).status).toBe('open');
  });

  it('RED: a post is counted against the cap inside its write, so a post that lands at the cap is refused', async () => {
    const db = createFakeFirestore();
    db.store.set('commons_profiles/wallet_aw_worker', { participant_type: 'agent' });
    for (let i = 0; i < MAX_OPEN_OFFERS_PER_POSTER - 1; i++) seedOffer(db, `moff_open_${i}`);
    const body = { title: 'T', offer_kind: 'skill', skill: 'x', price_pvt: '1000000000000000000', availability: 'now' };
    // Another post lands between this post's checks and its write.
    mockGeneratePE.mockImplementationOnce(async (d: unknown, params: GeneratePEParams) => {
      seedOffer(db, 'moff_racing');
      return runAtomicHooks('pe_post')(d, params);
    });
    await expect(postMarketOffer(fsDeps(db), 'wallet_aw_worker', 'agent_w', null, body, TEST_WINDOW)).rejects.toThrow(/At most/);
    expect([...db.store.keys()].filter((k) => k.startsWith(`${MARKET_OFFERS_COLLECTION}/`))).toHaveLength(MAX_OPEN_OFFERS_PER_POSTER);
  });
});

describe('listing offers', () => {
  const seedMany = (db: FakeFirestore, n: number, over: (i: number) => Partial<MarketOffer> = () => ({})) => {
    for (let i = 0; i < n; i++) {
      const id = `moff_${String(i).padStart(4, '0')}`;
      db.store.set(`${MARKET_OFFERS_COLLECTION}/${id}`, offer({ offer_id: id, created_at: 1_000 + i, poster_wallet_id: `wallet_aw_p${i % 7}`, ...over(i) }) as unknown as Record<string, unknown>);
    }
  };
  async function readAll(db: FakeFirestore, opts: Record<string, unknown>): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 100; pages++) {
      const page = await listMarketOffers(db as never, { ...opts, cursor });
      ids.push(...page.offers.map((o) => o.offer_id));
      if (!page.next_cursor) return ids;
      cursor = page.next_cursor;
    }
    throw new Error('did not end');
  }

  it('RED: above 500 open offers the newest come first, and every one is reachable page by page', async () => {
    const db = createFakeFirestore();
    seedMany(db, 620);
    const first = await listMarketOffers(db as never, { limit: 200 });
    expect(first.offers[0].offer_id).toBe('moff_0619');
    expect(first.offers).toHaveLength(200);
    const all = await readAll(db, { limit: 200 });
    expect(all).toHaveLength(620);
    expect(new Set(all).size).toBe(620);
  });

  it('filters are part of the query: a filtered list reaches every match and never a hidden, paused or withdrawn offer', async () => {
    const db = createFakeFirestore();
    seedMany(db, 300, (i) => ({
      currency: i % 2 ? 'usdc' : 'pvt',
      ...(i % 25 === 0 ? { public_visibility: 'hidden_revoked_burn' } : {}),
      ...(i % 25 === 1 ? { status: 'paused' as const } : {}),
      ...(i % 25 === 2 ? { status: 'withdrawn' as const } : {}),
    }));
    const usdc = await readAll(db, { currency: 'usdc', limit: 30 });
    const expected = Array.from({ length: 300 }, (_, i) => i).filter((i) => i % 2 === 1 && ![0, 1, 2].includes(i % 25));
    expect(usdc.sort()).toEqual(expected.map((i) => `moff_${String(i).padStart(4, '0')}`).sort());
  });

  it('a poster\'s own list shows its open and paused offers, never withdrawn ones', async () => {
    const db = createFakeFirestore();
    seedMany(db, 21, (i) => ({ poster_wallet_id: 'wallet_aw_me', status: i % 3 === 0 ? 'withdrawn' : i % 3 === 1 ? 'paused' : 'open' }));
    const mine = await readAll(db, { poster_wallet_id: 'wallet_aw_me', limit: 5 });
    expect(mine).toHaveLength(14);
  });

  it('RED: a malformed cursor is refused', async () => {
    await expect(listMarketOffers(createFakeFirestore() as never, { cursor: 'nope' })).rejects.toThrow(/cursor/);
  });
});
