import { randomUUID } from 'node:crypto';
import { Firestore } from 'firebase-admin/firestore';
import type { AgentBankDeps } from '../agent-bank/types';
import { privateFirestore } from '../provenance/private-store';
import { listFeatured, listFeaturedPage, produceFeaturedSnapshot } from './featured';
import { invalidateHiddenAccountMembership, publishHiddenAccountMembership } from './hidden-accounts-projection';
import { COMMONS_COLLECTIONS } from './types';
import { COMMONS_WANTS_COLLECTION, dispatchQueuedWantMatch, matchWant, produceWantMatchSnapshot, type WantDocument } from './wants';
import { enqueueRelayTask } from '../witnesses/github-task-queue';

jest.mock('../witnesses/github-task-queue', () => ({ enqueueRelayTask: jest.fn(async () => {}) }));

const suite = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') ? describe : describe.skip;

suite('bounded Commons views on native Firestore', () => {
  jest.setTimeout(60_000);
  let raw: Firestore, db: Firestore;
  const secret = process.env.RELAY_SIGNING_KEY;
  beforeAll(async () => {
    process.env.RELAY_SIGNING_KEY = 'emulator-only-bounded-commons-views';
    raw = new Firestore({ projectId: 'demo-provian-close', databaseId: 'commons-' + randomUUID().slice(0, 8) });
    db = privateFirestore(raw);
    await publishHiddenAccountMembership(db, { ids: new Set() }, Date.now());
  });
  afterAll(async () => {
    await raw.terminate();
    if (secret === undefined) delete process.env.RELAY_SIGNING_KEY;
    else process.env.RELAY_SIGNING_KEY = secret;
  });

  it('RED control ranks all active bids off request, pages them and removes a closed item immediately', async () => {
    const now = Date.now();
    const setup = raw.batch();
    const items = raw.collection(COMMONS_COLLECTIONS.HUMAN_JOBS);
    const placements = raw.collection(COMMONS_COLLECTIONS.FEATURED_PLACEMENTS);
    for (let i = 0; i < 125; i++) {
      const id = `job_${i}`;
      setup.create(items.doc(id), { status: 'open', poster_wallet_id: `human_${i}` });
      setup.create(placements.doc(`burn_${i}`), { board: 'human_jobs', item_id: id, wallet_id: `human_${i}`,
        amount_atomic: String(i + 1), created_at: now + i, featured_until: now + 100_000, burn_id: `burn_${i}` });
    }
    setup.create(placements.doc('extra'), { board: 'human_jobs', item_id: 'job_0', wallet_id: 'human_0',
      amount_atomic: '126', created_at: now, featured_until: now + 100_000, burn_id: 'extra' });
    await setup.commit();
    const history = await listFeatured({ db: raw }, 'human_jobs');
    expect(history).toHaveLength(125);
    expect(history[0]).toMatchObject({ item_id: 'job_0', amount_atomic: '127', bid_count: 2, rank: 1 });
    await produceFeaturedSnapshot(db, 'human_jobs:');
    const queryReads = jest.spyOn(Object.getPrototypeOf(placements.where('board', '==', 'human_jobs')), '_get');
    try {
      const first = await listFeaturedPage({ db }, 'human_jobs', Date.now(), null);
      const second = await listFeaturedPage({ db }, 'human_jobs', Date.now(), null, first.next_cursor!);
      const third = await listFeaturedPage({ db }, 'human_jobs', Date.now(), null, second.next_cursor!);
      expect(first.featured).toHaveLength(50);
      expect([...first.featured, ...second.featured, ...third.featured]).toEqual(history);
      expect(third.next_cursor).toBeNull();
      await items.doc('job_0').update({ status: 'cancelled' });
      expect((await listFeaturedPage({ db }, 'human_jobs', Date.now(), null)).featured[0].item_id).toBe('job_124');
      expect(queryReads).not.toHaveBeenCalled();
    } finally {
      queryReads.mockRestore();
    }
  });

  it('RED control checkpoints 300 eligible fulfillers across worker pages and reads none on the matching request', async () => {
    const now = Date.now();
    const want: WantDocument = { want_id: 'want_fixture', poster_wallet_id: 'human_fixture', poster_type: 'human',
      outcome: 'write a test', capabilities: ['testing'], budget_max_pvt: null, budget_max_usdc: null,
      preferred_chains: [], expiry: null, status: 'open', matched_fulfiller_wallet_id: null, linked_job_id: null,
      created_at: now, updated_at: now };
    const source = raw.collection(COMMONS_WANTS_COLLECTION).doc(want.want_id);
    const directory = raw.collection('agent_directory');
    const setup = raw.batch().create(source, want);
    for (let i = 0; i < 300; i++) {
      const id = `wallet_aw_${i}`;
      setup.create(directory.doc(id), { wallet_id: id, agent_id: `test_${i}`, address: '0x' + '1'.repeat(40),
        capabilities: ['testing'], display_name: `Test ${i}`, availability: 'available', pe_count: i });
    }
    await setup.commit();
    const deps = { db } as AgentBankDeps;
    const expected = await matchWant({ db: raw } as AgentBankDeps, want.want_id, { limit: 20 });
    expect(expected.candidates_considered).toBe(300);
    const enqueue = jest.fn(async () => {});
    const queries = jest.spyOn(Object.getPrototypeOf(directory.where('capabilities', 'array-contains-any', ['testing'])), '_get');
    try {
      await expect(matchWant(deps, want.want_id, { enqueue })).resolves.toMatchObject({ pending: true, matches: [] });
      expect(enqueue).toHaveBeenCalledWith({ kind: 'want_match', id: want.want_id });
      expect(queries).not.toHaveBeenCalled();
      await produceWantMatchSnapshot(deps, want.want_id);
      expect(queries).toHaveBeenCalledTimes(1);
      await expect(matchWant(deps, want.want_id, { enqueue })).resolves.toMatchObject({ pending: true });
      await dispatchQueuedWantMatch(deps);
      expect(enqueueRelayTask).toHaveBeenCalledWith(db, { kind: 'want_match', id: want.want_id });
      queries.mockClear();
      await produceWantMatchSnapshot(deps, want.want_id);
      expect(queries).toHaveBeenCalledTimes(1);
      queries.mockClear();
      await expect(matchWant(deps, want.want_id, { limit: 20, enqueue })).resolves.toEqual(expected);
      expect(queries).not.toHaveBeenCalled();
      await source.update({ status: 'cancelled', updated_at: now + 1 });
      await expect(matchWant(deps, want.want_id, { enqueue })).resolves.toMatchObject({ status: 'cancelled', matches: [] });
    } finally {
      queries.mockRestore();
    }
  });

  it('does not expose cached featured data across visibility invalidation', async () => {
    const change = db.batch();
    invalidateHiddenAccountMembership(db, change);
    await change.commit();
    const result = await listFeaturedPage({ db }, 'human_jobs', Date.now(), null);
    expect(result).toMatchObject({ featured: [], pending: true });
  });
});
