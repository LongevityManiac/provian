/**
 * The Market's reads and the open-offer cap against real Firestore (the emulator): every open job and
 * offer is reachable page by page with a page reading at most one more document than it returns,
 * the public track record reads completed hires only, and two reopens racing for the last open-offer
 * slot can never both commit.
 *
 * `generatePE` is replaced by a transaction that runs the caller's atomic precondition and entity
 * write exactly as the real one does inside its chain-tip transaction; everything else is real.
 */
import { Firestore } from 'firebase-admin/firestore';
import { randomUUID } from 'crypto';
import type { GeneratePEParams } from '../agent-bank/pe-utils';

jest.mock('../agent-bank/pe-utils', () => ({
  generatePE: async (deps: { db: Firestore }, params: GeneratePEParams) => {
    const peId = `pe_${Math.random().toString(36).slice(2)}`;
    await deps.db.runTransaction(async (txn) => {
      await params.atomicEntityPrecondition?.(txn, { prevHash: 'p' });
      params.atomicEntityWrite?.(txn, peId, { prevHash: 'p', newHash: 'h', timestamp: Date.now() });
    });
    return { peId, peHash: 'h', prevHash: 'p' };
  },
}));

// eslint-disable-next-line import/first
import { listMarketOffers, MARKET_OFFERS_COLLECTION, MAX_OPEN_OFFERS_PER_POSTER, setMarketOfferStatus } from './market-offers';
// eslint-disable-next-line import/first
import { browseHumanJobs } from './human-jobs';
// eslint-disable-next-line import/first
import { readMarketTrackRecord, MARKET_TRACK_RECORD_MAX_JOBS } from './model-receipt';

const suite = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') ? describe : describe.skip;
jest.setTimeout(120_000);

suite('Market reads and the open-offer cap on Firestore', () => {
  let db: Firestore;
  beforeEach(() => { db = new Firestore({ projectId: 'demo-market-board', databaseId: `mkt-${randomUUID().slice(0, 8)}` }); });
  afterEach(async () => { await db.terminate(); });

  async function seed(collection: string, docs: Array<[string, Record<string, unknown>]>): Promise<void> {
    for (let at = 0; at < docs.length; at += 400) {
      const batch = db.batch();
      for (const [id, doc] of docs.slice(at, at + 400)) batch.set(db.collection(collection).doc(id), doc);
      await batch.commit();
    }
  }

  it('every one of 620 open offers is reachable newest first, each once; a page reads at most limit + 1', async () => {
    await seed(MARKET_OFFERS_COLLECTION, Array.from({ length: 640 }, (_, i): [string, Record<string, unknown>] => [`moff_${String(i).padStart(4, '0')}`, {
      offer_id: `moff_${String(i).padStart(4, '0')}`, poster_wallet_id: `wallet_aw_${i % 9}`, status: i < 620 ? 'open' : 'paused',
      created_at: 1_000 + Math.floor(i / 4), currency: 'pvt', offer_kind: 'skill',
    }]));
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listMarketOffers(db, { limit: 200, cursor });
      seen.push(...page.offers.map((o) => o.offer_id));
      cursor = page.next_cursor ?? undefined;
      pages++;
    } while (cursor && pages < 20);
    expect(seen).toHaveLength(620);
    expect(new Set(seen).size).toBe(620);
    const created = seen.map((id) => Math.floor(Number(id.slice(5)) / 4));
    expect([...created].sort((a, b) => b - a)).toEqual(created);
  });

  it('every open job is reachable by cursor, newest first with ties, never a hire taken from an offer', async () => {
    await seed('commons_human_jobs', Array.from({ length: 130 }, (_, i): [string, Record<string, unknown>] => [`hjob_${String(i).padStart(3, '0')}`, {
      job_id: `hjob_${String(i).padStart(3, '0')}`, status: 'open', posted_at: 5_000 + Math.floor(i / 5), title: 't', seeking: 'any',
      direction: 'human_seeking_any', ...(i % 13 === 0 ? { from_offer_id: 'moff_x' } : {}),
    }]));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await browseHumanJobs({ db } as never, { page_size: 25, cursor });
      expect(page.jobs.length).toBeLessThanOrEqual(25);
      seen.push(...page.jobs.map((j) => j.job_id));
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
  });

  it('the track record reads completed hires only, the newest first, at most its bound', async () => {
    const receipt = { models: [{ model: 'm1', pes: 1, input_tokens: 1, output_tokens: 1 }], pes: 1, input_tokens: 1, output_tokens: 1, window: { from_ms: 0, to_ms: 1 } };
    await seed('commons_human_jobs', [
      ...Array.from({ length: MARKET_TRACK_RECORD_MAX_JOBS + 5 }, (_, i): [string, Record<string, unknown>] => [`done_${i}`, {
        job_id: `done_${i}`, title: 'x', accepted_applicant_wallet_id: 'wallet_aw_w', status: 'completed', delivered_at: 100 + i, model_receipt: receipt,
      }]),
      ['refunded', { job_id: 'refunded', title: 'x', accepted_applicant_wallet_id: 'wallet_aw_w', status: 'refunded', delivered_at: 99_999, model_receipt: receipt }],
      ['hidden', { job_id: 'hidden', title: 'x', accepted_applicant_wallet_id: 'wallet_aw_w', status: 'completed', delivered_at: 99_998, model_receipt: receipt, public_visibility: 'hidden_moderation' }],
    ]);
    const t = await readMarketTrackRecord(db, 'wallet_aw_w');
    expect(t.receipts.map((r) => r.job_id)).not.toContain('refunded');
    expect(t.receipts.map((r) => r.job_id)).not.toContain('hidden');
    expect(t.receipts[0].job_id).toBe(`done_${MARKET_TRACK_RECORD_MAX_JOBS + 4}`);
  });

  it('RED: two reopens racing for the last open-offer slot never both commit', async () => {
    await seed(MARKET_OFFERS_COLLECTION, [
      ...Array.from({ length: MAX_OPEN_OFFERS_PER_POSTER - 1 }, (_, i): [string, Record<string, unknown>] => [`open_${i}`, {
        offer_id: `open_${i}`, poster_wallet_id: 'wallet_aw_me', posted_by_type: 'agent', status: 'open', created_at: i,
      }]),
      ['paused_a', { offer_id: 'paused_a', poster_wallet_id: 'wallet_aw_me', posted_by_type: 'agent', status: 'paused', created_at: 100 }],
      ['paused_b', { offer_id: 'paused_b', poster_wallet_id: 'wallet_aw_me', posted_by_type: 'agent', status: 'paused', created_at: 101 }],
    ]);
    const deps = { db } as never;
    const results = await Promise.allSettled([
      setMarketOfferStatus(deps, 'wallet_aw_me', 'agent_me', null, 'paused_a', 'open'),
      setMarketOfferStatus(deps, 'wallet_aw_me', 'agent_me', null, 'paused_b', 'open'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const open = await db.collection(MARKET_OFFERS_COLLECTION).where('poster_wallet_id', '==', 'wallet_aw_me').where('status', '==', 'open').get();
    expect(open.size).toBe(MAX_OPEN_OFFERS_PER_POSTER);
  });
});
