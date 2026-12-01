jest.mock('./human-jobs', () => ({
  acceptApplicant: jest.fn(),
  parseUsdcBudget: (v: unknown) => { if (typeof v !== 'number' || !(v > 0)) throw new Error('bad usdc'); return v; },
  resolveHumanJobEscrowChain: () => 'base',
  resolveUsdcHireEscrowChain: async () => 'base',
  resolvePosterEvmAddress: async () => '0x' + '1'.repeat(40),
}));

import { acceptApplicant } from './human-jobs';
import { MARKET_OFFERS_COLLECTION, parseOfferTerms, setMarketOfferStatus, takeMarketOffer, type MarketOffer } from './market-offers';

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

  it('only the poster changes an offer; withdrawn is final', async () => {
    const db = memoryDb(seed(offer()));
    await expect(setMarketOfferStatus(db as never, 'someone', 'moff_1', 'paused')).rejects.toThrow(/Only the poster/);
    expect((await setMarketOfferStatus(db as never, 'wallet_aw_worker', 'moff_1', 'withdrawn')).status).toBe('withdrawn');
    await expect(setMarketOfferStatus(db as never, 'wallet_aw_worker', 'moff_1', 'open')).rejects.toThrow(/withdrawn/);
  });
});
