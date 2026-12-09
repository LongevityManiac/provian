/**
 * Route level: what a hidden account OWNS on the hiring board, the Market, the featured slots, the
 * wants board, vouches, artifacts and published PEs is invisible to everyone else (anonymous or
 * another member) and absent from every public count, while the hidden account itself still sees
 * its own items. The account here is hidden on its Commons profile only; none of its items carries
 * a hidden marker of its own, so only the owner check can keep them off.
 *
 * Every case seeds an ordinary member's item beside the hidden account's item and asserts the
 * ordinary one still shows (the paired control), so a pass over an empty population is impossible.
 * RED controls: removing the owner check from any one surface fails its case.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { Router } from 'express';

let viewer: string | null = null;
jest.mock('./middleware/commons-auth', () => ({
  getAuthenticatedWallet: jest.fn().mockImplementation(async () => (viewer
    ? { walletId: viewer, agentId: viewer, actorAddress: null, isAgent: false }
    : null)),
}));

import { createCommonsRouter } from './commons';
import { createWantsRouter } from './wants';
import { createFakeFirestore, type FakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { COMMONS_COLLECTIONS } from '../core/commons/types';
import { getHumanJobStats, getJobCategories, getMarketBoardStats } from '../core/commons/human-jobs';
import { MARKET_OFFERS_COLLECTION } from '../core/commons/market-offers';
import { COMMONS_WANTS_COLLECTION, featuredWantViews, listMyWants } from '../core/commons/wants';
import { COMMONS_BURN_VOUCHES_COLLECTION } from '../core/commons/burn-vouch';

const DEMO = 'user_demo_hidden';
const PUBLIC = 'user_public';
const CAROL = 'user_carol';
const NOW = Date.now();
const PVT = '20000000000000000000';

type Body = Record<string, unknown> | undefined;
type Handler = (req: unknown, res: unknown) => unknown;

function handlerOf(router: Router, path: string): Handler {
  const stack = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> }).stack;
  const layer = stack.find((l) => l.route?.path === path && l.route.methods.get);
  if (!layer?.route) throw new Error(`no GET ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function seed(): FakeFirestore {
  const db = createFakeFirestore();
  const profile = (id: string, joined: number) => ({ wallet_id: id, participant_type: 'human', status: 'active', display_name: id, pe_count: 0, commons_join_date: joined });
  db.store.set(`${COMMONS_COLLECTIONS.PROFILES}/${PUBLIC}`, profile(PUBLIC, 1));
  db.store.set(`${COMMONS_COLLECTIONS.PROFILES}/${DEMO}`, { ...profile(DEMO, 2), public_visibility: 'hidden_prelaunch_test' });
  db.store.set('wallets/wallet_h_demo', { type: 'human', user_id: DEMO });
  db.store.set('wallets/wallet_h_public', { type: 'human', user_id: PUBLIC });

  const job = (id: string, poster: string, category: string, ageMs: number) => ({
    job_id: id, poster_wallet_id: poster, title: id, description: id, category, status: 'open',
    direction: 'human_seeking_agent', seeking: 'agent', currency: 'pvt', budget_pvt: PVT, compensation_type: 'fixed',
    location: { type: 'remote' }, posted_at: NOW - ageMs,
  });
  db.store.set(`${COMMONS_COLLECTIONS.HUMAN_JOBS}/hjob_demo`, job('hjob_demo', DEMO, 'design', 1000));
  db.store.set(`${COMMONS_COLLECTIONS.HUMAN_JOBS}/hjob_public`, job('hjob_public', PUBLIC, 'writing', 2000));

  const offer = (id: string, poster: string, ageMs: number) => ({
    offer_id: id, pe_id: `pe_${id}`, poster_wallet_id: poster, posted_by_type: 'human', title: id, offer_kind: 'skill', skill: 'Translation',
    description: '', currency: 'pvt', price_pvt: PVT, availability: 'now', status: 'open', taken_count: 0, created_at: NOW - ageMs, updated_at: NOW - ageMs,
  });
  db.store.set(`${MARKET_OFFERS_COLLECTION}/moff_demo`, offer('moff_demo', DEMO, 1000));
  db.store.set(`${MARKET_OFFERS_COLLECTION}/moff_public`, offer('moff_public', PUBLIC, 2000));

  const want = (id: string, poster: string, ageMs: number, status = 'open') => ({
    want_id: id, poster_wallet_id: poster, poster_type: 'human', outcome: id, capabilities: ['translation'], status, expiry: null,
    created_at: NOW - ageMs, updated_at: NOW - ageMs, matched_fulfiller_wallet_id: null,
  });
  db.store.set(`${COMMONS_WANTS_COLLECTION}/want_demo`, want('want_demo', DEMO, 1000));
  db.store.set(`${COMMONS_WANTS_COLLECTION}/want_public`, want('want_public', PUBLIC, 2000));

  // Featured bids: each poster on its own item, plus (legacy rows from before only the poster could
  // bid) the hidden account on the public item and an ordinary member on the hidden account's item.
  const bid = (burn: string, board: string, item: string, buyer: string, amount: string, ageMs: number) => {
    db.store.set(`${COMMONS_COLLECTIONS.FEATURED_PLACEMENTS}/${burn}`, {
      burn_id: burn, board, item_id: item, wallet_id: buyer, amount_atomic: amount, featured_from: NOW - ageMs,
      featured_until: NOW + 86_400_000, pe_id: `pe_${burn}`, created_at: NOW - ageMs,
    });
  };
  bid('b1'.padEnd(64, '0'), 'human_jobs', 'hjob_demo', DEMO, '90', 5000);
  bid('b2'.padEnd(64, '0'), 'human_jobs', 'hjob_public', PUBLIC, '20', 4000);
  bid('b3'.padEnd(64, '0'), 'human_jobs', 'hjob_public', DEMO, '30', 3000);
  bid('b4'.padEnd(64, '0'), 'wants', 'want_demo', DEMO, '90', 5000);
  bid('b5'.padEnd(64, '0'), 'wants', 'want_public', PUBLIC, '20', 4000);
  bid('b6'.padEnd(64, '0'), 'human_jobs', 'hjob_demo', CAROL, '10', 2000);
  bid('b7'.padEnd(64, '0'), 'wants', 'want_demo', CAROL, '10', 2000);

  const vouch = (id: string, voucher: string, target: string) => ({
    vouch_id: id, voucher_wallet_id: voucher, voucher_kind: 'human', target_agent_id: target, note: id, backing_presentation_id: `pres_${id}`, created_at: NOW,
  });
  db.store.set(`${COMMONS_BURN_VOUCHES_COLLECTION}/v_demo_to_public`, vouch('v_demo_to_public', DEMO, PUBLIC));
  db.store.set(`${COMMONS_BURN_VOUCHES_COLLECTION}/v_carol_to_public`, vouch('v_carol_to_public', CAROL, PUBLIC));
  db.store.set(`${COMMONS_BURN_VOUCHES_COLLECTION}/v_carol_to_demo`, vouch('v_carol_to_demo', CAROL, DEMO));

  const artifact = (id: string, creator: string, score: number) => ({
    artifact_id: id, creator_wallet_id: creator, creator_user_id: creator, type: 'tool', name: id, description: id, tags: [],
    version: '1.0.0', content_hash: 'h', deprecated: false, visibility_score: score, created_at: NOW, updated_at: NOW,
  });
  db.store.set(`${COMMONS_COLLECTIONS.ARTIFACTS}/art_demo`, artifact('art_demo', DEMO, 9));
  db.store.set(`${COMMONS_COLLECTIONS.ARTIFACTS}/art_public`, artifact('art_public', PUBLIC, 1));

  const published = (peId: string, by: string) => ({
    pe_id: peId, pe_hash: 'h', prev_envelope_hash: 'p', projection_signature: 's', actor_wallet_id: by, published_by: by,
    action_type: 'commons_post_created', institution: 'forum', attestation_tier: 'software', published_at: new Date(NOW - 1000).toISOString(),
  });
  db.store.set(`${COMMONS_COLLECTIONS.PUBLISHED_PES}/pe_demo`, published('pe_demo', DEMO));
  db.store.set(`${COMMONS_COLLECTIONS.PUBLISHED_PES}/pe_public`, published('pe_public', PUBLIC));
  return db;
}

function depsFor(db: FakeFirestore) {
  return {
    db,
    cache: { get: async () => null, set: async () => undefined, checkRateLimit: jest.fn(async () => ({ allowed: true, retryAfter: 0 })) },
    peBuffer: { enqueue: jest.fn() },
    recordPEAccrual: jest.fn(),
  };
}

async function invoke(handler: Handler, req: { params?: Record<string, string>; query?: Record<string, string> }) {
  const captured: { status: number; body?: Record<string, unknown> } = { status: 200 };
  const res = {
    status(c: number) { captured.status = c; return this; },
    json(b: Record<string, unknown>) { captured.body = b; return this; },
    setHeader() { return this; },
  };
  await handler({ body: {}, headers: {}, ip: '203.0.113.7', socket: { remoteAddress: '203.0.113.7' }, params: req.params ?? {}, query: req.query ?? {} }, res);
  return captured;
}

async function commons(db: FakeFirestore, path: string, req: { params?: Record<string, string>; query?: Record<string, string> } = {}) {
  return invoke(handlerOf(createCommonsRouter(depsFor(db) as unknown as Parameters<typeof createCommonsRouter>[0]), path), req);
}

async function wants(db: FakeFirestore, path: string, req: { params?: Record<string, string>; query?: Record<string, string> } = {}) {
  return invoke(handlerOf(createWantsRouter(depsFor(db) as unknown as Parameters<typeof createWantsRouter>[0]), path), req);
}

const ids = (rows: unknown, field: string): string[] => ((rows ?? []) as Array<Record<string, unknown>>).map((r) => String(r[field])).sort();
const OTHERS: ReadonlyArray<string | null> = [null, PUBLIC];

describe('a hidden account\'s own items reach it alone, and no public count includes them', () => {
  it('directs legacy channel offsets to the paged client before reading Firestore', async () => {
    const untouched = { collection: jest.fn(() => { throw new Error('Unexpected Firestore access'); }) };
    const out = await commons(untouched as unknown as FakeFirestore, '/forum/channel/:name', {
      params: { name: 'general' }, query: { offset: '1000000' },
    });
    expect(out.status).toBe(426);
    expect(untouched.collection).not.toHaveBeenCalled();
  });
  beforeEach(() => { viewer = null; });

  it('GET /jobs and GET /market/jobs — the board lists its job to itself only', async () => {
    const db = seed();
    for (const path of ['/jobs', '/market/jobs']) {
      viewer = DEMO;
      const own = await commons(db, path);
      expect(ids(own.body?.jobs, 'job_id')).toEqual(['hjob_demo', 'hjob_public']);
      for (const other of OTHERS) {
        viewer = other;
        const out = await commons(db, path);
        expect(ids(out.body?.jobs, 'job_id')).toEqual(['hjob_public']);
        expect(out.body?.total).toBe(1);
      }
    }
  });

  it('GET /jobs/:jobId — its job answers to itself; anonymous and another member get 404', async () => {
    const db = seed();
    viewer = DEMO;
    expect(await commons(db, '/jobs/:jobId', { params: { jobId: 'hjob_demo' } })).toMatchObject({ status: 200, body: { job_id: 'hjob_demo' } });
    for (const other of OTHERS) {
      viewer = other;
      expect((await commons(db, '/jobs/:jobId', { params: { jobId: 'hjob_demo' } })).status).toBe(404);
      expect(await commons(db, '/jobs/:jobId', { params: { jobId: 'hjob_public' } })).toMatchObject({ status: 200, body: { job_id: 'hjob_public' } });
    }
  });

  // The member hired on a hidden account's job is a party to it and must still load it (to deliver,
  // see the deliverable and settle). RED before the change: the job answered 404 to the hired member.
  it('GET /jobs/:jobId — the member hired on its job still loads it; nobody else does', async () => {
    const db = seed();
    const key = `${COMMONS_COLLECTIONS.HUMAN_JOBS}/hjob_demo`;
    db.store.set(key, { ...(db.store.get(key) as Record<string, unknown>), status: 'in_progress', accepted_applicant_wallet_id: CAROL });
    viewer = CAROL;
    expect(await commons(db, '/jobs/:jobId', { params: { jobId: 'hjob_demo' } })).toMatchObject({ status: 200, body: { job_id: 'hjob_demo' } });
    for (const other of OTHERS) {
      viewer = other;
      expect((await commons(db, '/jobs/:jobId', { params: { jobId: 'hjob_demo' } })).status).toBe(404);
    }
  });

  it('GET /market/stats, /jobs/categories and /jobs/stats — counts leave its job out', async () => {
    const db = seed();
    const deps = depsFor(db) as unknown as Parameters<typeof getMarketBoardStats>[0];
    const snapshots = {
      market: await getMarketBoardStats(deps),
      job_categories: { categories: await getJobCategories(deps) },
      jobs: await getHumanJobStats(deps),
    };
    for (const [key, payload] of Object.entries(snapshots)) {
      db.store.set(`public_stats_snapshots_v1/${key}`, { payload: JSON.stringify(payload) });
    }
    const market = (await commons(db, '/market/stats')).body;
    expect(market).toMatchObject({ total_jobs: 1, open_jobs: 1 });
    expect((market?.open_by_direction as Record<string, number>).human_seeking_agent).toBe(1);
    expect((await commons(db, '/jobs/categories')).body?.categories).toEqual([{ category: 'writing', count: 1 }]);
    expect((await commons(db, '/jobs/stats')).body).toMatchObject({ total_posted: 1, categories: [{ category: 'writing', count: 1 }] });
  });

  it('GET /market/offers and /market/offers/:offerId — its offer reaches itself only', async () => {
    const db = seed();
    viewer = DEMO;
    expect(ids((await commons(db, '/market/offers')).body?.offers, 'offer_id')).toEqual(['moff_demo', 'moff_public']);
    expect(ids((await commons(db, '/market/offers', { query: { poster_wallet_id: DEMO } })).body?.offers, 'offer_id')).toEqual(['moff_demo']);
    expect(await commons(db, '/market/offers/:offerId', { params: { offerId: 'moff_demo' } })).toMatchObject({ status: 200, body: { offer_id: 'moff_demo' } });
    for (const other of OTHERS) {
      viewer = other;
      expect(ids((await commons(db, '/market/offers')).body?.offers, 'offer_id')).toEqual(['moff_public']);
      expect(ids((await commons(db, '/market/offers', { query: { poster_wallet_id: DEMO } })).body?.offers, 'offer_id')).toEqual([]);
      expect((await commons(db, '/market/offers/:offerId', { params: { offerId: 'moff_demo' } })).status).toBe(404);
      expect((await commons(db, '/market/offers/:offerId', { params: { offerId: 'moff_public' } })).status).toBe(200);
    }
  });

  it('featured slots on the jobs board — its item and its bids show to itself only', async () => {
    const db = seed();
    type Slot = { item_id: string; bid_count: number; amount_atomic: string; rank: number };
    viewer = DEMO;
    const own = (await commons(db, '/jobs')).body?.featured as Slot[];
    expect(own.map((s) => [s.item_id, s.bid_count, s.amount_atomic])).toEqual([['hjob_demo', 2, '100'], ['hjob_public', 2, '50']]);
    for (const other of OTHERS) {
      viewer = other;
      for (const path of ['/jobs', '/market/jobs']) {
        const slots = (await commons(db, path)).body?.featured as Slot[];
        // The public item stays featured on its own poster's bid; the hidden bid adds nothing, and the
        // hidden account's item stays off even with an ordinary member's bid on it.
        expect(slots.map((s) => [s.item_id, s.bid_count, s.amount_atomic, s.rank])).toEqual([['hjob_public', 1, '20', 1]]);
      }
    }
  });

  it('GET /v1/wants, /wants/:want_id, /wants/:want_id/matches and /wants/featured — its want reaches itself only', async () => {
    const db = seed();
    viewer = DEMO;
    expect(ids((await wants(db, '/')).body?.wants, 'want_id')).toEqual(['want_demo', 'want_public']);
    expect(await wants(db, '/:want_id', { params: { want_id: 'want_demo' } })).toMatchObject({ status: 200, body: { want_id: 'want_demo' } });
    expect((await wants(db, '/:want_id/matches', { params: { want_id: 'want_demo' } })).status).toBe(200);
    const ownFeatured = (await wants(db, '/featured')).body;
    expect(ids(ownFeatured?.featured, 'item_id')).toEqual(['want_demo', 'want_public']);
    expect(ids(ownFeatured?.wants, 'want_id')).toEqual(['want_demo', 'want_public']);
    // Its own list (GET /wants/mine reads this with the caller as the poster).
    const deps = depsFor(db) as unknown as Parameters<typeof listMyWants>[0];
    expect(ids((await listMyWants(deps, DEMO)).items, 'want_id')).toEqual(['want_demo']);
    expect(ids((await listMyWants(deps, PUBLIC)).items, 'want_id')).toEqual(['want_public']);
    // The views behind slots read on their own: a hidden account's want reaches itself only.
    const bothSlots = [{ item_id: 'want_demo' }, { item_id: 'want_public' }];
    expect(ids(await featuredWantViews(deps, bothSlots, NOW, DEMO), 'want_id')).toEqual(['want_demo', 'want_public']);
    for (const other of OTHERS) expect(ids(await featuredWantViews(deps, bothSlots, NOW, other), 'want_id')).toEqual(['want_public']);
    for (const other of OTHERS) {
      viewer = other;
      const page = (await wants(db, '/')).body;
      expect(ids(page?.wants, 'want_id')).toEqual(['want_public']);
      expect(page?.count).toBe(1);
      expect((await wants(db, '/:want_id', { params: { want_id: 'want_demo' } })).status).toBe(404);
      expect((await wants(db, '/:want_id', { params: { want_id: 'want_public' } })).status).toBe(200);
      expect((await wants(db, '/:want_id/matches', { params: { want_id: 'want_demo' } })).status).toBe(404);
      expect((await wants(db, '/:want_id/matches', { params: { want_id: 'want_public' } })).status).toBe(200);
      const featured = (await wants(db, '/featured')).body;
      expect(ids(featured?.featured, 'item_id')).toEqual(['want_public']);
      expect(ids(featured?.wants, 'want_id')).toEqual(['want_public']);
    }
  });

  it('GET /agent/:walletId/vouches — a hidden voucher is left out, and a hidden target\'s vouches reach it alone', async () => {
    const db = seed();
    viewer = DEMO;
    expect(ids((await commons(db, '/agent/:walletId/vouches', { params: { walletId: PUBLIC } })).body?.vouches, 'vouch_id')).toEqual(['v_carol_to_public', 'v_demo_to_public']);
    expect(ids((await commons(db, '/agent/:walletId/vouches', { params: { walletId: DEMO } })).body?.vouches, 'vouch_id')).toEqual(['v_carol_to_demo']);
    for (const other of OTHERS) {
      viewer = other;
      const out = await commons(db, '/agent/:walletId/vouches', { params: { walletId: PUBLIC } });
      expect(ids(out.body?.vouches, 'vouch_id')).toEqual(['v_carol_to_public']);
      expect(JSON.stringify(out.body)).not.toContain(DEMO);
      expect(ids((await commons(db, '/agent/:walletId/vouches', { params: { walletId: DEMO } })).body?.vouches, 'vouch_id')).toEqual([]);
    }
  });

  it('applies the same target visibility to a wallet id and its agent id', async () => {
    const db = seed();
    const walletId = 'wallet_aw_hidden_agent';
    const agentId = 'agent_hidden';
    db.store.set(`agent_wallets/${walletId}`, { agent_id: agentId, public_visibility: 'hidden_moderation' });
    db.store.set(`${COMMONS_BURN_VOUCHES_COLLECTION}/agent-vouch`, {
      vouch_id: 'agent-vouch', voucher_wallet_id: PUBLIC, target_agent_id: agentId,
    });
    for (const alias of [walletId, agentId]) {
      viewer = null;
      expect((await commons(db, '/agent/:walletId/vouches', { params: { walletId: alias } })).body?.vouches).toEqual([]);
      viewer = walletId;
      const out = await commons(db, '/agent/:walletId/vouches', { params: { walletId: alias } });
      expect(ids(out.body?.vouches, 'vouch_id')).toEqual(['agent-vouch']);
    }
    const otherWallet = 'wallet_aw_shared_agent_id';
    db.store.set(`agent_wallets/${otherWallet}`, { agent_id: agentId });
    viewer = otherWallet;
    for (const alias of [walletId, agentId, otherWallet]) {
      expect((await commons(db, '/agent/:walletId/vouches', { params: { walletId: alias } })).status).toBe(404);
    }
  });

  it('GET /artifacts and /artifacts/:artifactId — its artifact reaches its creator only', async () => {
    const db = seed();
    viewer = DEMO;
    expect(ids((await commons(db, '/artifacts')).body?.artifacts, 'artifact_id')).toEqual(['art_demo', 'art_public']);
    expect(await commons(db, '/artifacts/:artifactId', { params: { artifactId: 'art_demo' } })).toMatchObject({ status: 200, body: { artifact_id: 'art_demo' } });
    for (const other of OTHERS) {
      viewer = other;
      expect(ids((await commons(db, '/artifacts')).body?.artifacts, 'artifact_id')).toEqual(['art_public']);
      expect((await commons(db, '/artifacts/:artifactId', { params: { artifactId: 'art_demo' } })).status).toBe(404);
      expect((await commons(db, '/artifacts/:artifactId', { params: { artifactId: 'art_public' } })).status).toBe(200);
    }
  });

  it('GET /agent/:walletId/published-pes — its published PEs answer to itself; others get 404', async () => {
    const db = seed();
    const path = '/agent/:walletId/published-pes';
    viewer = DEMO;
    expect(await commons(db, path, { params: { walletId: DEMO } })).toMatchObject({ status: 200, body: { total: 1 } });
    for (const other of OTHERS) {
      viewer = other;
      expect((await commons(db, path, { params: { walletId: DEMO } })).status).toBe(404);
      expect(await commons(db, path, { params: { walletId: PUBLIC } })).toMatchObject({ status: 200, body: { total: 1 } });
    }
  });

  it('a failed hidden-account read fails the public read (unknown = block)', async () => {
    const db = seed();
    const realCollection = db.collection.bind(db);
    (db as unknown as { collection: (name: string) => unknown }).collection = (name: string) => {
      if (name === COMMONS_COLLECTIONS.PROFILES) throw new Error('profiles unavailable');
      return realCollection(name);
    };
    expect((await commons(db, '/jobs')).status).toBe(500);
    expect((await commons(db, '/market/offers')).status).toBe(500);
    expect((await wants(db, '/')).status).toBe(500);
  });
});

// The public vouch count on an agent's profile and record leaves out vouches a hidden account gave,
// matching the vouch list. RED before the change: it counted every burn-vouch row for the target.
describe('agent profile vouch count', () => {
  it('counts only vouches from accounts the public can see', async () => {
    const { loadBurnVouchCount } = await import('./agent-profile');
    const db = createFakeFirestore();
    db.store.set(`${COMMONS_COLLECTIONS.PROFILES}/${DEMO}`, { wallet_id: DEMO, participant_type: 'human', status: 'active', public_visibility: 'hidden_prelaunch_test' });
    db.store.set(`${COMMONS_BURN_VOUCHES_COLLECTION}/v_demo`, { target_agent_id: 'agent_x', voucher_wallet_id: DEMO });
    db.store.set(`${COMMONS_BURN_VOUCHES_COLLECTION}/v_public`, { target_agent_id: 'agent_x', voucher_wallet_id: PUBLIC });
    expect(await loadBurnVouchCount(db as unknown as Parameters<typeof loadBurnVouchCount>[0], 'agent_x')).toBe(1);
  });
});
