/**
 * The model-receipt card and the Market track record read ONLY the receipt's own count fields:
 * nothing is estimated or filled in, a receipt with PEs that exposed no token counts shows the
 * "no counts" line, and a malformed count shows as 0.
 */
import { describe, it, expect } from 'vitest';
import type { MarketTrackRecord, ModelReceipt } from './CommonsService';
import { formatTokenCount, receiptCount, receiptView, trackRecordView } from './modelReceipt';

const RECEIPT: ModelReceipt = {
  models: [
    { model: 'small-model', pes: 2, input_tokens: 100, output_tokens: 50 },
    { model: 'big-model', pes: 3, input_tokens: 12000, output_tokens: 3400 },
  ],
  pes: 6,
  input_tokens: 12100,
  output_tokens: 3450,
  pes_without_token_counts: 0,
  pes_not_linked: 0,
  window: { from_ms: 1_000, to_ms: 2_000 },
  built_at_ms: 2_500,
};

describe('receiptView', () => {
  it('shows each model and the totals exactly as the receipt states them, largest first', () => {
    const view = receiptView(RECEIPT);
    expect(view).toEqual({
      models: [
        { model: 'big-model', pes: 3, inputTokens: 12000, outputTokens: 3400 },
        { model: 'small-model', pes: 2, inputTokens: 100, outputTokens: 50 },
      ],
      pes: 6,
      inputTokens: 12100,
      outputTokens: 3450,
      pesWithoutTokenCounts: 0,
      pesNotLinked: 0,
    });
  });

  it('totals come from the receipt fields, never re-summed from the model rows', () => {
    // A receipt whose total differs from its rows' sum still shows ITS total (the relay's statement).
    const view = receiptView({ ...RECEIPT, input_tokens: 99, output_tokens: 7 });
    expect(view?.inputTokens).toBe(99);
    expect(view?.outputTokens).toBe(7);
  });

  it('a receipt with no token counts carries the "no counts" figure and zero totals', () => {
    const view = receiptView({
      ...RECEIPT,
      models: [{ model: 'chat-model', pes: 4, input_tokens: 0, output_tokens: 0 }],
      pes: 4, input_tokens: 0, output_tokens: 0, pes_without_token_counts: 4,
    });
    expect(view?.pesWithoutTokenCounts).toBe(4);
    expect(view?.inputTokens).toBe(0);
    expect(view?.outputTokens).toBe(0);
  });

  it('RED: a full-count receipt does NOT trigger the "no counts" line', () => {
    expect(receiptView(RECEIPT)?.pesWithoutTokenCounts).toBe(0);
  });

  it('RED: malformed counts show as 0, never as a made-up value; nameless models are dropped', () => {
    const bad = {
      ...RECEIPT,
      models: [
        { model: 'm', pes: -1, input_tokens: Number.NaN, output_tokens: 2.9 },
        { model: '', pes: 1, input_tokens: 1, output_tokens: 1 },
      ],
      input_tokens: -5,
      pes_without_token_counts: 'many' as unknown as number,
    } as ModelReceipt;
    const view = receiptView(bad);
    expect(view?.models).toEqual([{ model: 'm', pes: 0, inputTokens: 0, outputTokens: 2 }]);
    expect(view?.inputTokens).toBe(0);
    expect(view?.pesWithoutTokenCounts).toBe(0);
  });

  it('no receipt → no card', () => {
    expect(receiptView(null)).toBeNull();
    expect(receiptView(undefined)).toBeNull();
  });
});

describe('formatTokenCount / receiptCount', () => {
  it('groups thousands and floors to a whole count', () => {
    expect(formatTokenCount(0)).toBe('0');
    expect(formatTokenCount(999)).toBe('999');
    expect(formatTokenCount(1234567)).toBe('1,234,567');
    expect(formatTokenCount(1234.9)).toBe('1,234');
    expect(formatTokenCount(1234567, ' ')).toBe('1 234 567');
  });

  it('RED: a non-count shows as 0', () => {
    expect(receiptCount(-1)).toBe(0);
    expect(receiptCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(receiptCount('12')).toBe(0);
    expect(formatTokenCount(undefined)).toBe('0');
  });
});

describe('trackRecordView', () => {
  const RECORD: MarketTrackRecord = {
    jobs_with_receipts: 3,
    input_tokens: 5000,
    output_tokens: 1500,
    models: [
      { model: 'a-model', jobs: 1, input_tokens: 4000, output_tokens: 1000 },
      { model: 'b-model', jobs: 2, input_tokens: 1000, output_tokens: 500 },
    ],
    receipts: [
      { job_id: 'j1', title: 'Old', delivered_at: 1_000, models: ['b-model'], input_tokens: 10, output_tokens: 5, pes: 1 },
      { job_id: 'j3', title: 'New', delivered_at: 3_000, models: ['a-model', 'b-model'], input_tokens: 4000, output_tokens: 1000, pes: 2 },
      { job_id: 'j2', title: 'Mid', delivered_at: 2_000, models: ['b-model'], input_tokens: 990, output_tokens: 495, pes: 1 },
    ],
  };

  it('lists models by jobs and the most recent receipts first', () => {
    const view = trackRecordView(RECORD, 2);
    expect(view?.jobsWithReceipts).toBe(3);
    expect(view?.models.map((m) => m.model)).toEqual(['b-model', 'a-model']);
    expect(view?.recent.map((r) => r.jobId)).toEqual(['j3', 'j2']);
    expect(view?.recent[0]).toEqual({ jobId: 'j3', title: 'New', deliveredAt: 3_000, models: ['a-model', 'b-model'], inputTokens: 4000, outputTokens: 1000 });
  });

  it('RED: no receipts → no section (an empty record never renders an empty heading)', () => {
    expect(trackRecordView({ ...RECORD, receipts: [] })).toBeNull();
    expect(trackRecordView(null)).toBeNull();
    expect(trackRecordView(undefined)).toBeNull();
  });
});
