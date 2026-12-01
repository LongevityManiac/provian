import { buildModelReceipt, foldModelReceipt, foldTrackRecord, parseNamedReceiptPes } from './model-receipt';
import type { MeterModelUsageAct } from '../meter/meter-commit';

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
});
