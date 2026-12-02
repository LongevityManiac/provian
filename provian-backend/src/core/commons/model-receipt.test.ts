import {
  buildModelReceipt, foldModelReceipt, foldTrackRecord, MARKET_TRACK_RECORD_MAX_JOBS, MODEL_RECEIPT_BATCH_LAG_MS, parseNamedReceiptPes,
  readMarketTrackRecord, refreshDueModelReceipts,
} from './model-receipt';
import type { MeterModelUsageAct } from '../meter/meter-commit';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';

const act = (pe_id: string, ts: number, models: string[], i: number | null, o: number | null): MeterModelUsageAct =>
  ({ pe_id, ts, action_type: 'agent_tool_orchestration', models, input_tokens: i, output_tokens: o });

/** A minimal Firestore: batch records by (actor_id, day) and wallet docs. */
function fakeDb(batches: Array<{ actor_id: string; day: string; model_usage_acts: MeterModelUsageAct[] }>, docs: Record<string, Record<string, unknown>> = {}) {
  const query = (filters: Array<[string, unknown]>) => ({
    where: (f: string, _op: string, v: unknown) => query([...filters, [f, v]]),
    get: async () => ({ docs: batches.filter(b => filters.every(([f, v]) => (b as Record<string, unknown>)[f] === v)).map(b => ({ get: (k: string) => (b as Record<string, unknown>)[k], data: () => b })) }),
  });
  return {
    collection: (name: string) => ({
      where: (f: string, _op: string, v: unknown) => (name === 'meter_batches_v1' ? query([[f, v]]) : query([['__none', 1]])),
      doc: (id: string) => ({ get: async () => ({ exists: !!docs[`${name}/${id}`], data: () => docs[`${name}/${id}`] }) }),
    }),
  } as never;
}

describe('model receipts', () => {
  const window = { fromMs: 1_000, toMs: 5_000 };

  it('links the worker\'s model-and-token PEs inside the window; RED: a PE outside it is not counted', () => {
    const r = foldModelReceipt([
      act('a', 2_000, ['claude-opus-5-5'], 100, 10),
      act('b', 3_000, ['gpt-6.2'], 50, 5),
      act('c', 6_000, ['gpt-6.2'], 999, 999), // after delivery
      act('d', 500, ['gpt-6.2'], 999, 999),   // before acceptance
    ], window, null, 7_000);
    expect(r.pes).toBe(2);
    expect([r.input_tokens, r.output_tokens]).toEqual([150, 15]);
    expect(r.models.map(m => m.model)).toEqual(['claude-opus-5-5', 'gpt-6.2']);
    expect(r.pes_not_linked).toBe(0);
  });

  it('a delivery that names PEs links only those; a named PE that is not the worker\'s or is outside the window is not linked', () => {
    const r = foldModelReceipt([act('a', 2_000, ['m1'], 1, 1), act('b', 3_000, ['m2'], 2, 2), act('late', 9_000, ['m3'], 3, 3)], window, ['b', 'late', 'someone-else'], 10_000);
    expect(r.pes).toBe(1);
    expect(r.models.map(m => m.model)).toEqual(['m2']);
    expect(r.pes_not_linked).toBe(2);
  });

  it('counts a source that exposed no tokens as linked without inventing a count', () => {
    const r = foldModelReceipt([act('a', 2_000, ['m1'], null, null), act('b', 2_500, ['m1'], 4, 6)], window, null, 7_000);
    expect([r.pes, r.input_tokens, r.output_tokens, r.pes_without_token_counts]).toEqual([2, 4, 6, 1]);
  });

  it('reads only the worker\'s own batch records; RED: another actor\'s batches in the same days are not read', async () => {
    const day = new Date(2_000).toISOString().slice(0, 10);
    const db = fakeDb([
      { actor_id: 'wallet_aw_worker', day, model_usage_acts: [act('mine', 2_000, ['m1'], 10, 1)] },
      { actor_id: 'agent_worker', day, model_usage_acts: [act('chain', 2_100, ['m2'], 20, 2)] },
      { actor_id: 'someone_else', day, model_usage_acts: [act('theirs', 2_200, ['m9'], 1000, 1000)] },
    ], { 'agent_wallets/wallet_aw_worker': { agent_id: 'agent_worker' } });
    const r = await buildModelReceipt(db, 'wallet_aw_worker', window, null, 7_000);
    expect(r.pes).toBe(2);
    expect(r.models.map(m => m.model).sort()).toEqual(['m1', 'm2']);
    expect(r.input_tokens).toBe(30);
  });

  it('validates named PE ids', () => {
    expect(parseNamedReceiptPes(undefined)).toBeNull();
    expect(parseNamedReceiptPes(['a', 'a', { pe_id: 'b' }, { pe: { pe_id: 'c' } }])).toEqual(['a', 'b', 'c']);
    expect(() => parseNamedReceiptPes('a')).toThrow();
    expect(() => parseNamedReceiptPes([1])).toThrow();
  });

  it('a worker\'s track record sums its delivered receipts; jobs with no receipt are not counted', () => {
    const receipt = foldModelReceipt([act('a', 2_000, ['m1'], 10, 1)], window, null, 7_000);
    const t = foldTrackRecord([
      { job_id: 'j1', title: 'One', delivered_at: 5_000, model_receipt: receipt },
      { job_id: 'j2', title: 'Two', delivered_at: 6_000, model_receipt: null },
    ]);
    expect(t.jobs_with_receipts).toBe(1);
    expect(t.models).toEqual([{ model: 'm1', jobs: 1, input_tokens: 10, output_tokens: 1 }]);
    expect(JSON.stringify(t)).not.toContain('description');
  });

  it('RED: a person\'s delivery that names no PEs leaves out their AI chat sessions; naming one links it', async () => {
    const day = new Date(2_000).toISOString().slice(0, 10);
    const chat = { ...act('chat', 2_500, ['gpt-6.2'], 400, 40), action_type: 'ai_conversation' };
    const db = fakeDb([{ actor_id: 'user_person', day, model_usage_acts: [act('work', 2_000, ['m1'], 10, 1), chat] }]);
    const auto = await buildModelReceipt(db, 'user_person', window, null, 7_000);
    expect(auto.pes).toBe(1);
    expect(auto.models.map(m => m.model)).toEqual(['m1']);
    const named = await buildModelReceipt(db, 'user_person', window, ['work', 'chat'], 7_000);
    expect(named.pes).toBe(2);
    expect(named.input_tokens).toBe(410);
    // An agent has no in-app chat: its auto-linked receipt is unchanged by the rule.
    const agentDb = fakeDb([{ actor_id: 'wallet_aw_worker', day, model_usage_acts: [act('work', 2_000, ['m1'], 10, 1), chat] }]);
    expect((await buildModelReceipt(agentDb, 'wallet_aw_worker', window, null, 7_000)).pes).toBe(2);
  });

  it('RED: the public track record reads completed hires only, never a hidden, refunded or disputed one, bounded and newest first', async () => {
    const db = createFakeFirestore();
    const receipt = foldModelReceipt([act('a', 2_000, ['m1'], 10, 1)], window, null, 7_000);
    const seed = (id: string, over: Record<string, unknown>) => db.store.set(`commons_human_jobs/${id}`, {
      job_id: id, title: id, accepted_applicant_wallet_id: 'wallet_aw_w', status: 'completed', delivered_at: 5_000, model_receipt: receipt, ...over,
    });
    seed('done', {});
    seed('hidden_mod', { public_visibility: 'hidden_moderation' });
    seed('hidden_burn', { public_visibility: 'hidden_revoked_burn' });
    seed('hidden_fixture', { public_visibility: 'hidden_prelaunch_test' });
    seed('refunded', { status: 'refunded' });
    seed('disputed', { status: 'disputed' });
    seed('in_progress', { status: 'in_progress' });
    seed('other_worker', { accepted_applicant_wallet_id: 'wallet_aw_other' });
    const t = await readMarketTrackRecord(db as never, 'wallet_aw_w');
    expect(t.receipts.map(r => r.job_id)).toEqual(['done']);
    expect(t.jobs_with_receipts).toBe(1);
    for (let i = 0; i < MARKET_TRACK_RECORD_MAX_JOBS + 30; i++) seed(`many_${i}`, { delivered_at: 10_000 + i });
    const big = await readMarketTrackRecord(db as never, 'wallet_aw_w');
    expect(big.receipts).toHaveLength(MARKET_TRACK_RECORD_MAX_JOBS);
    expect(big.receipts[0].job_id).toBe(`many_${MARKET_TRACK_RECORD_MAX_JOBS + 29}`);
  });

  it('a receipt marked for refresh is re-read once its batch-lag window closes; a batch that landed after confirmation is picked up', async () => {
    const day = new Date(2_000).toISOString().slice(0, 10);
    const db = createFakeFirestore();
    const early = foldModelReceipt([act('a', 2_000, ['m1'], 10, 1)], window, null, 5_100);
    db.store.set('commons_human_jobs/j1', {
      job_id: 'j1', accepted_applicant_wallet_id: 'wallet_aw_w', delivered_at: 5_000, model_receipt: early,
      model_receipt_pe_ids: null, model_receipt_refresh_at: 5_000 + MODEL_RECEIPT_BATCH_LAG_MS,
    });
    // The worker's late batch: landed after the poster's quick confirmation.
    db.store.set('meter_batches_v1/b1', { actor_id: 'wallet_aw_w', day, model_usage_acts: [act('a', 2_000, ['m1'], 10, 1), act('late', 4_000, ['m2'], 20, 2)] });
    // Not due yet: nothing is read.
    expect(await refreshDueModelReceipts({ db: db as never }, 5_000 + MODEL_RECEIPT_BATCH_LAG_MS - 1)).toEqual({ scanned: 0, refreshed: 0, failures: 0 });
    const report = await refreshDueModelReceipts({ db: db as never }, 5_000 + MODEL_RECEIPT_BATCH_LAG_MS);
    expect(report).toEqual({ scanned: 1, refreshed: 1, failures: 0 });
    const job = db.store.get('commons_human_jobs/j1') as { model_receipt: { pes: number }; model_receipt_refresh_at?: number };
    expect(job.model_receipt.pes).toBe(2);
    expect(job).not.toHaveProperty('model_receipt_refresh_at');
  });

  it('RED: a refresh that fails keeps its mark and is made again on the next run', async () => {
    const db = createFakeFirestore();
    db.store.set('commons_human_jobs/j1', {
      job_id: 'j1', accepted_applicant_wallet_id: 'wallet_aw_w', delivered_at: 5_000,
      model_receipt: foldModelReceipt([], window, null, 5_100), model_receipt_refresh_at: 10,
    });
    const realCollection = db.collection.bind(db);
    (db as { collection: unknown }).collection = (name: string) => {
      if (name === 'meter_batches_v1') throw new Error('read failed');
      return realCollection(name);
    };
    expect(await refreshDueModelReceipts({ db: db as never }, 1_000_000_000)).toEqual({ scanned: 1, refreshed: 0, failures: 1 });
    expect(db.store.get('commons_human_jobs/j1')).toMatchObject({ model_receipt_refresh_at: 10 });
    (db as { collection: unknown }).collection = realCollection;
    expect(await refreshDueModelReceipts({ db: db as never }, 1_000_000_000)).toEqual({ scanned: 1, refreshed: 1, failures: 0 });
    expect(db.store.get('commons_human_jobs/j1')).not.toHaveProperty('model_receipt_refresh_at');
  });
});
