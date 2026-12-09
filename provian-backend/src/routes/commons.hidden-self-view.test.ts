/**
 * Route level: the Commons read routes pass the signed-in caller through, so a hidden account (a
 * store-review demo wallet, hidden on its Commons profile) keeps a working Commons for itself while
 * everyone else, anonymous or another member, still gets it hidden.
 *
 * RED controls: dropping the caller on GET /agent/:walletId, GET /registry or GET /feed (or passing
 * null for the published-activity branch of the feed) fails these cases; the anonymous and
 * other-member cases are the paired controls that the account stays hidden.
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
import { createFakeFirestore, type FakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { COMMONS_COLLECTIONS } from '../core/commons/types';

const DEMO = 'user_demo_hidden';
const PUBLIC = 'user_public';

function handlerOf(router: Router, path: string) {
  const stack = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown) => unknown }> } }> }).stack;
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
  const published = (peId: string, actor: string) => ({
    pe_id: peId, pe_hash: 'h', prev_envelope_hash: 'p', projection_signature: 's', actor_wallet_id: actor,
    action_type: 'commons_post_created', institution: 'forum', attestation_tier: 'software', published_at: new Date(Date.now() - 1000).toISOString(),
  });
  db.store.set(`${COMMONS_COLLECTIONS.PUBLISHED_PES}/pe_demo`, published('pe_demo', DEMO));
  db.store.set(`${COMMONS_COLLECTIONS.PUBLISHED_PES}/pe_public`, published('pe_public', PUBLIC));
  const post = (id: string, author: string, ageMs: number) => ({
    post_id: id, pe_id: `pe_${id}`, author_wallet_id: author, author_type: 'human', channel: 'general', title: id, content: id,
    parent_post_id: null, root_post_id: null, depth: 0, parent_author_wallet_id: null, upvotes: 0, downvotes: 0, challenge_count: 0,
    reply_count: 0, comment_count: 0, score: 0, hot_score: 1, created_at: Date.now() - ageMs, edited_pe_ids: [], is_pinned: false, is_flagged: false,
  });
  db.store.set(`${COMMONS_COLLECTIONS.FORUM_POSTS}/post_demo`, post('post_demo', DEMO, 1000));
  db.store.set(`${COMMONS_COLLECTIONS.FORUM_POSTS}/post_public`, post('post_public', PUBLIC, 2000));
  db.store.set(`${COMMONS_COLLECTIONS.FORUM_CHANNELS}/general`, { name: 'general', post_count: 2 });
  return db;
}

async function call(db: FakeFirestore, path: string, req: { params?: Record<string, string>; query?: Record<string, string> } = {}) {
  const deps = {
    db,
    cache: { get: async () => null, set: async () => undefined, checkRateLimit: async () => ({ allowed: true }) },
    peBuffer: { enqueue: jest.fn() },
    recordPEAccrual: jest.fn(),
  } as unknown as Parameters<typeof createCommonsRouter>[0];
  const captured: { status: number; body?: Record<string, unknown> } = { status: 200 };
  const res = {
    status(c: number) { captured.status = c; return this; },
    json(b: Record<string, unknown>) { captured.body = b; return this; },
    setHeader() { return this; },
  };
  await handlerOf(createCommonsRouter(deps), path)({ body: {}, headers: {}, params: req.params ?? {}, query: req.query ?? {} }, res);
  return captured;
}

describe('Commons read routes pass the caller: a hidden account sees itself, nobody else does', () => {
  beforeEach(() => { viewer = null; });

  it('GET /agent/:walletId — its own profile answers; anonymous and another member get 404', async () => {
    const db = seed();
    viewer = DEMO;
    expect(await call(db, '/agent/:walletId', { params: { walletId: DEMO } })).toMatchObject({ status: 200, body: { wallet_id: DEMO } });
    for (const other of [null, PUBLIC]) {
      viewer = other;
      expect((await call(db, '/agent/:walletId', { params: { walletId: DEMO } })).status).toBe(404);
    }
  });

  it('GET /registry — lists it to itself only', async () => {
    const db = seed();
    const ids = (b: Record<string, unknown> | undefined) => ((b?.profiles ?? []) as Array<{ wallet_id: string }>).map((p) => p.wallet_id).sort();
    viewer = DEMO;
    expect(ids((await call(db, '/registry')).body)).toEqual([PUBLIC, DEMO].sort());
    for (const other of [null, PUBLIC]) {
      viewer = other;
      expect(ids((await call(db, '/registry')).body)).toEqual([PUBLIC]);
    }
  });

  it('GET /feed — its own published activity reaches it alone', async () => {
    const db = seed();
    // Published activity only: the forum branch has its own case below.
    for (const key of [...db.store.keys()]) if (key.startsWith(`${COMMONS_COLLECTIONS.FORUM_POSTS}/`)) db.store.delete(key);
    const actors = (b: Record<string, unknown> | undefined) => [...new Set(((b?.items ?? []) as Array<{ actor_wallet_id: string }>).map((i) => i.actor_wallet_id))].sort();
    viewer = DEMO;
    expect(actors((await call(db, '/feed')).body)).toEqual([PUBLIC, DEMO].sort());
    for (const other of [null, PUBLIC]) {
      viewer = other;
      expect(actors((await call(db, '/feed')).body)).toEqual([PUBLIC]);
    }
  });

  it('GET /forum/channel/:name and GET /forum/posts — its own posts reach it alone', async () => {
    const db = seed();
    const posts = (b: Record<string, unknown> | undefined) => ((b?.posts ?? []) as Array<{ post_id: string }>).map((p) => p.post_id).sort();
    for (const [path, req] of [['/forum/channel/:name', { params: { name: 'general' } }], ['/forum/posts', { query: { channel: 'general', sort: 'new' } }]] as const) {
      viewer = DEMO;
      expect(posts((await call(db, path, req)).body)).toEqual(['post_demo', 'post_public']);
      for (const other of [null, PUBLIC]) {
        viewer = other;
        expect(posts((await call(db, path, req)).body)).toEqual(['post_public']);
      }
    }
  });
});
