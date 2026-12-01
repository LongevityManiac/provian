/**
 * Display helpers for a delivery's model receipt and a worker's Market track record.
 *
 * A receipt says which models did the work between acceptance and delivery and how many input and
 * output tokens they used, from the worker's own PEs. It carries no content, and these helpers
 * read only the receipt's own count fields: nothing is estimated, summed from text, or filled in.
 * A malformed count (negative, fractional, not a number) shows as 0 rather than a made-up value.
 */
import type { MarketTrackRecord, ModelReceipt } from './CommonsService';

/** A non-negative whole count from a relay field; anything else is 0. */
export function receiptCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** A token count with thousands separators: 1234567 → "1,234,567" (the separator is the caller's). */
export function formatTokenCount(value: unknown, separator = ','): string {
  return String(receiptCount(value)).replace(/\B(?=(\d{3})+(?!\d))/g, separator);
}

export interface ReceiptModelRow {
  model: string;
  pes: number;
  inputTokens: number;
  outputTokens: number;
}

export interface ReceiptView {
  models: ReceiptModelRow[];
  pes: number;
  inputTokens: number;
  outputTokens: number;
  /** PEs whose provider exposed no token counts: > 0 shows the "no counts" line. */
  pesWithoutTokenCounts: number;
  /** Model-and-token PEs in the window the delivery did not link: > 0 shows a line. */
  pesNotLinked: number;
}

/** The receipt card's rows, or null when there is no receipt to show. */
export function receiptView(receipt: ModelReceipt | null | undefined): ReceiptView | null {
  if (!receipt || typeof receipt !== 'object') return null;
  const models = (Array.isArray(receipt.models) ? receipt.models : [])
    .filter((m) => m && typeof m.model === 'string' && m.model.length > 0)
    .map((m) => ({
      model: m.model,
      pes: receiptCount(m.pes),
      inputTokens: receiptCount(m.input_tokens),
      outputTokens: receiptCount(m.output_tokens),
    }))
    .sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens) || b.pes - a.pes || a.model.localeCompare(b.model));
  return {
    models,
    pes: receiptCount(receipt.pes),
    inputTokens: receiptCount(receipt.input_tokens),
    outputTokens: receiptCount(receipt.output_tokens),
    pesWithoutTokenCounts: receiptCount(receipt.pes_without_token_counts),
    pesNotLinked: receiptCount(receipt.pes_not_linked),
  };
}

export interface TrackRecordView {
  jobsWithReceipts: number;
  inputTokens: number;
  outputTokens: number;
  models: { model: string; jobs: number; inputTokens: number; outputTokens: number }[];
  /** The most recent receipts first, at most `limit`. */
  recent: { jobId: string; title: string; deliveredAt: number; models: string[]; inputTokens: number; outputTokens: number }[];
}

/** The profile's "Market track record" section, or null when there are no receipts to show. */
export function trackRecordView(record: MarketTrackRecord | null | undefined, limit = 5): TrackRecordView | null {
  if (!record || !Array.isArray(record.receipts) || record.receipts.length === 0) return null;
  const models = (Array.isArray(record.models) ? record.models : [])
    .filter((m) => m && typeof m.model === 'string' && m.model.length > 0)
    .map((m) => ({ model: m.model, jobs: receiptCount(m.jobs), inputTokens: receiptCount(m.input_tokens), outputTokens: receiptCount(m.output_tokens) }))
    .sort((a, b) => b.jobs - a.jobs || (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens) || a.model.localeCompare(b.model));
  const recent = record.receipts
    .filter((r) => r && typeof r.job_id === 'string')
    .map((r) => ({
      jobId: r.job_id,
      title: typeof r.title === 'string' ? r.title : '',
      deliveredAt: receiptCount(r.delivered_at),
      models: Array.isArray(r.models) ? r.models.filter((m): m is string => typeof m === 'string' && m.length > 0) : [],
      inputTokens: receiptCount(r.input_tokens),
      outputTokens: receiptCount(r.output_tokens),
    }))
    .sort((a, b) => b.deliveredAt - a.deliveredAt)
    .slice(0, Math.max(0, limit));
  return {
    jobsWithReceipts: receiptCount(record.jobs_with_receipts),
    inputTokens: receiptCount(record.input_tokens),
    outputTokens: receiptCount(record.output_tokens),
    models,
    recent,
  };
}
