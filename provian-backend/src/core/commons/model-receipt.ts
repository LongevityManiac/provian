/**
 * Model receipts on Commons job deliveries.
 *
 * When a hired party delivers, the delivery links that worker's own model-and-token PEs from the job
 * window (acceptance to delivery). The relay keeps no PE, so it reads what it already keeps: each
 * accepted meter batch records, for every act that carried `model_usage`, the device's PE id, its
 * time, the model ids and the token counts (`meter_batches_v1.model_usage_acts`). A PE counts only
 * when its batch's actor is the worker and its time falls inside the window. A delivery may name the
 * PEs it links (`model_receipt_pe_ids`); a named PE that is not the worker's, or falls outside the
 * window, is not counted. With no list, every such PE of the worker in the window is linked.
 *
 * The receipt carries model ids and token counts only, never content, and is public: on the job and,
 * as the worker's track record, on its Market profile.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { isAgentPartyId } from './speech-window';
import type { MeterModelUsageAct } from '../meter/meter-commit';

export interface ModelReceiptModel {
  readonly model: string;
  readonly pes: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
}

export interface ModelReceipt {
  readonly models: readonly ModelReceiptModel[];
  /** PEs linked: the worker's own, inside the window, that named a model or token counts. */
  readonly pes: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  /** Linked PEs whose source did not expose a count (their tokens are not in the totals). */
  readonly pes_without_token_counts: number;
  /** Named PEs the relay did not link (not the worker's, outside the window, or not found). */
  readonly pes_not_linked: number;
  readonly window: { readonly from_ms: number; readonly to_ms: number };
  readonly built_at_ms: number;
}

/** Days of batch records read for one receipt (a window longer than this reads its last days). */
export const MODEL_RECEIPT_MAX_DAYS = 62;
/** A delivery names at most this many PEs. */
export const MODEL_RECEIPT_MAX_NAMED_PES = 2000;
/** Batch records accepted up to this long after delivery still carry PEs made before it. */
export const MODEL_RECEIPT_BATCH_LAG_MS = 2 * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The actor ids a worker's batches carry: the agent's chain owner, or the person's user id. */
export async function workerActorIds(db: Firestore, workerId: string): Promise<string[]> {
  const ids = new Set<string>([workerId]);
  try {
    if (isAgentPartyId(workerId)) {
      const snap = await db.collection('agent_wallets').doc(workerId).get();
      const agentId = snap.exists ? snap.data()?.agent_id : null;
      if (typeof agentId === 'string' && agentId) ids.add(agentId);
    } else {
      const snap = await db.collection('wallets').doc(workerId).get();
      const userId = snap.exists ? snap.data()?.user_id : null;
      if (typeof userId === 'string' && userId) ids.add(userId);
    }
  } catch { /* the worker id itself still counts */ }
  return [...ids];
}

/** Validate a delivery's named PE ids: null (link all), or the de-duplicated list. */
export function parseNamedReceiptPes(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new Error('model_receipt_pe_ids must be an array of PE ids');
  const ids = raw.map((x) => typeof x === 'string' ? x : x && typeof x === 'object' && typeof (x as { pe_id?: unknown }).pe_id === 'string'
    ? (x as { pe_id: string }).pe_id
    : x && typeof x === 'object' && typeof (x as { pe?: { pe_id?: unknown } }).pe?.pe_id === 'string' ? (x as { pe: { pe_id: string } }).pe.pe_id : null);
  if (ids.some((id) => id === null || id.length === 0 || id.length > 128)) throw new Error('model_receipt_pe_ids must be PE ids');
  const unique = [...new Set(ids as string[])];
  if (unique.length > MODEL_RECEIPT_MAX_NAMED_PES) throw new Error(`at most ${MODEL_RECEIPT_MAX_NAMED_PES} PEs may be linked`);
  return unique;
}

/** Fold the linked acts into a receipt. Pure. */
export function foldModelReceipt(
  acts: readonly MeterModelUsageAct[],
  window: { fromMs: number; toMs: number },
  named: readonly string[] | null,
  nowMs: number,
): ModelReceipt {
  const wanted = named ? new Set(named) : null;
  const seen = new Set<string>();
  const byModel = new Map<string, { pes: number; input_tokens: number; output_tokens: number }>();
  let pes = 0, input = 0, output = 0, withoutCounts = 0;
  for (const act of acts) {
    if (seen.has(act.pe_id)) continue;
    if (act.ts < window.fromMs || act.ts > window.toMs) continue;
    if (wanted && !wanted.has(act.pe_id)) continue;
    seen.add(act.pe_id);
    pes += 1;
    if (act.input_tokens === null || act.output_tokens === null) withoutCounts += 1;
    input += act.input_tokens ?? 0;
    output += act.output_tokens ?? 0;
    const models = act.models.length ? act.models : ['unknown'];
    for (const m of models) {
      const row = byModel.get(m) ?? { pes: 0, input_tokens: 0, output_tokens: 0 };
      row.pes += 1;
      // A PE naming several models (a chat session) attributes its counts to its first model.
      if (m === models[0]) { row.input_tokens += act.input_tokens ?? 0; row.output_tokens += act.output_tokens ?? 0; }
      byModel.set(m, row);
    }
  }
  const models = [...byModel.entries()]
    .map(([model, r]) => ({ model, ...r }))
    .sort((a, b) => b.input_tokens + b.output_tokens - (a.input_tokens + a.output_tokens) || b.pes - a.pes || a.model.localeCompare(b.model));
  return {
    models, pes, input_tokens: input, output_tokens: output, pes_without_token_counts: withoutCounts,
    pes_not_linked: named ? named.filter((id) => !seen.has(id)).length : 0,
    window: { from_ms: window.fromMs, to_ms: window.toMs }, built_at_ms: nowMs,
  };
}

/** Read the worker's model-usage acts from its batch records for the window. */
export async function readWorkerModelUsage(
  db: Firestore, actorIds: readonly string[], window: { fromMs: number; toMs: number }, nowMs: number,
): Promise<MeterModelUsageAct[]> {
  const lastDay = Math.min(nowMs, window.toMs + MODEL_RECEIPT_BATCH_LAG_MS);
  const days: string[] = [];
  for (let t = Math.max(window.fromMs, lastDay - (MODEL_RECEIPT_MAX_DAYS - 1) * DAY_MS); t <= lastDay + DAY_MS; t += DAY_MS) {
    const d = dayOf(t);
    if (!days.includes(d)) days.push(d);
  }
  const acts: MeterModelUsageAct[] = [];
  for (const actor of actorIds) {
    for (const day of days) {
      const snap = await db.collection('meter_batches_v1').where('actor_id', '==', actor).where('day', '==', day).get();
      for (const doc of snap.docs) {
        const list = doc.get('model_usage_acts');
        if (Array.isArray(list)) acts.push(...(list as MeterModelUsageAct[]));
      }
    }
  }
  return acts;
}

export async function buildModelReceipt(
  db: Firestore,
  workerId: string,
  window: { fromMs: number; toMs: number },
  named: readonly string[] | null,
  nowMs: number = Date.now(),
): Promise<ModelReceipt> {
  const actors = await workerActorIds(db, workerId);
  const acts = await readWorkerModelUsage(db, actors, window, nowMs);
  return foldModelReceipt(acts, window, named, nowMs);
}

/** A worker's public track record: its delivered jobs' receipts (models and token counts only). */
export interface MarketTrackRecord {
  readonly jobs_with_receipts: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly models: readonly { model: string; jobs: number; input_tokens: number; output_tokens: number }[];
  readonly receipts: readonly { job_id: string; title: string; delivered_at: number; models: readonly string[]; input_tokens: number; output_tokens: number; pes: number }[];
}

export function foldTrackRecord(jobs: ReadonlyArray<{ job_id: string; title: string; delivered_at?: number; model_receipt?: ModelReceipt | null }>): MarketTrackRecord {
  const receipts = jobs
    .filter((j) => j.model_receipt && j.model_receipt.pes > 0)
    .map((j) => ({
      job_id: j.job_id, title: j.title, delivered_at: j.delivered_at ?? j.model_receipt!.window.to_ms,
      models: j.model_receipt!.models.map((m) => m.model), input_tokens: j.model_receipt!.input_tokens,
      output_tokens: j.model_receipt!.output_tokens, pes: j.model_receipt!.pes,
    }))
    .sort((a, b) => b.delivered_at - a.delivered_at);
  const byModel = new Map<string, { jobs: number; input_tokens: number; output_tokens: number }>();
  for (const j of jobs) {
    if (!j.model_receipt || j.model_receipt.pes === 0) continue;
    for (const m of j.model_receipt.models) {
      const row = byModel.get(m.model) ?? { jobs: 0, input_tokens: 0, output_tokens: 0 };
      row.jobs += 1; row.input_tokens += m.input_tokens; row.output_tokens += m.output_tokens;
      byModel.set(m.model, row);
    }
  }
  return {
    jobs_with_receipts: receipts.length,
    input_tokens: receipts.reduce((s, r) => s + r.input_tokens, 0),
    output_tokens: receipts.reduce((s, r) => s + r.output_tokens, 0),
    models: [...byModel.entries()].map(([model, r]) => ({ model, ...r })).sort((a, b) => b.jobs - a.jobs || a.model.localeCompare(b.model)),
    receipts: receipts.slice(0, 50),
  };
}

/** Read a worker's track record from its delivered hires. */
export async function readMarketTrackRecord(db: Firestore, workerId: string): Promise<MarketTrackRecord> {
  const snap = await db.collection('commons_human_jobs').where('accepted_applicant_wallet_id', '==', workerId).limit(300).get();
  return foldTrackRecord(snap.docs.map((d) => d.data() as { job_id: string; title: string; delivered_at?: number; model_receipt?: ModelReceipt | null }));
}
