/**
 * Model receipts on Commons job deliveries.
 *
 * When a hired party delivers, the delivery links that worker's own model-and-token PEs from the job
 * window (acceptance to delivery). The relay keeps no PE, so it reads what it already keeps: each
 * accepted meter batch records, for every act that carried `model_usage`, the device's PE id, its
 * time, the model ids and the token counts (`meter_batches_v1.model_usage_acts`). A PE counts only
 * when its batch's actor is the worker and its time falls inside the window. A delivery may name the
 * PEs it links (`model_receipt_pe_ids`); a named PE that is not the worker's, or falls outside the
 * window, is not counted. With no list, every such PE of the worker in the window is linked, except
 * a person's AI chat sessions (`ai_conversation`, the app's Chat): a conversation is linked only when
 * the worker names it.
 *
 * The receipt carries model ids and token counts only, never content, and is public: on the job and,
 * as the worker's track record, on its Market profile. The track record shows completed hires only,
 * and never a hidden one.
 *
 * A worker's batch can land after its delivery (up to {@link MODEL_RECEIPT_BATCH_LAG_MS} later). The
 * delivery therefore marks its receipt for one more read once that lag has passed
 * (`model_receipt_refresh_at`), and {@link refreshDueModelReceipts} makes that read; a read that fails
 * keeps the mark and is made again on the next run.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { isAgentPartyId } from './speech-window';
import type { MeterModelUsageAct } from '../meter/meter-commit';
import { isHiddenPrelaunchTest } from './public-visibility';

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

/**
 * The act types a person's delivery never links unless it names them: the app's AI chat sessions. A
 * person's conversations are their own; a public receipt shows one only when the person chose it.
 */
export const PERSON_CHAT_ACTION_TYPES: ReadonlySet<string> = new Set(['ai_conversation']);
/** The most completed hires a public track record reads (the newest). */
export const MARKET_TRACK_RECORD_MAX_JOBS = 50;
/** The most receipts one refresh run re-reads. The rest wait for the next run. */
export const MODEL_RECEIPT_REFRESH_BATCH = 100;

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

/**
 * Fold the linked acts into a receipt. Pure. `autoLinkExcludes` names the act types that link only
 * when named (a person's chat sessions); with a named list it has no effect.
 */
export function foldModelReceipt(
  acts: readonly MeterModelUsageAct[],
  window: { fromMs: number; toMs: number },
  named: readonly string[] | null,
  nowMs: number,
  autoLinkExcludes: ReadonlySet<string> = new Set<string>(),
): ModelReceipt {
  const wanted = named ? new Set(named) : null;
  const seen = new Set<string>();
  const byModel = new Map<string, { pes: number; input_tokens: number; output_tokens: number }>();
  let pes = 0, input = 0, output = 0, withoutCounts = 0;
  for (const act of acts) {
    if (seen.has(act.pe_id)) continue;
    if (act.ts < window.fromMs || act.ts > window.toMs) continue;
    if (wanted && !wanted.has(act.pe_id)) continue;
    if (!wanted && autoLinkExcludes.has(act.action_type)) continue;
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
  return foldModelReceipt(acts, window, named, nowMs, autoLinkExcludesFor(workerId));
}

/** What a worker's delivery leaves out when it names no PEs: a person's chat sessions; nothing for an agent. */
export function autoLinkExcludesFor(workerId: string): ReadonlySet<string> {
  return isAgentPartyId(workerId) ? new Set<string>() : PERSON_CHAT_ACTION_TYPES;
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

/** The job fields a track record reads. */
type TrackRecordJob = {
  job_id: string; title: string; status?: unknown; public_visibility?: unknown; delivered_at?: number; model_receipt?: ModelReceipt | null;
};

/**
 * Whether a job counts toward a public track record: completed work (paid out to the worker), never a
 * hidden one. A refunded, disputed or still-open hire is not completed work.
 */
export function countsTowardTrackRecord(job: { status?: unknown; public_visibility?: unknown }): boolean {
  return job.status === 'completed' && !isHiddenPrelaunchTest(job);
}

/**
 * Read a worker's public track record: the receipts of its newest completed hires, at most
 * {@link MARKET_TRACK_RECORD_MAX_JOBS} of them. The query asks for completed hires only, newest
 * delivery first, so a read costs at most that many documents however many hires the worker has.
 */
export async function readMarketTrackRecord(db: Firestore, workerId: string): Promise<MarketTrackRecord> {
  const snap = await db.collection('commons_human_jobs')
    .where('accepted_applicant_wallet_id', '==', workerId)
    .where('status', '==', 'completed')
    .orderBy('delivered_at', 'desc')
    .limit(MARKET_TRACK_RECORD_MAX_JOBS)
    .select('job_id', 'title', 'status', 'public_visibility', 'delivered_at', 'model_receipt')
    .get();
  return foldTrackRecord(snap.docs.map((d) => d.data() as TrackRecordJob).filter(countsTowardTrackRecord));
}

export interface ModelReceiptRefreshReport {
  scanned: number;
  refreshed: number;
  failures: number;
}

/**
 * Re-read every receipt whose batch-lag window has closed (`model_receipt_refresh_at` has passed), so
 * a batch the worker sent after its delivery — or after a quick confirmation — is on the receipt. A
 * receipt read once the window has closed is final, and its mark is removed. A read that fails, or a
 * delivery that changed meanwhile, keeps its own mark for the next run.
 */
export async function refreshDueModelReceipts(
  deps: { db: Firestore },
  nowMs: number = Date.now(),
): Promise<ModelReceiptRefreshReport> {
  const report: ModelReceiptRefreshReport = { scanned: 0, refreshed: 0, failures: 0 };
  const { FieldValue } = await import('firebase-admin/firestore');
  const due = await deps.db.collection('commons_human_jobs')
    .where('model_receipt_refresh_at', '<=', nowMs)
    .orderBy('model_receipt_refresh_at', 'asc')
    .limit(MODEL_RECEIPT_REFRESH_BATCH)
    .get();
  for (const doc of due.docs) {
    report.scanned++;
    try {
      const job = doc.data() as {
        accepted_applicant_wallet_id?: string; delivered_at?: number; model_receipt?: ModelReceipt | null;
        model_receipt_pe_ids?: string[] | null; model_receipt_refresh_at?: number;
      };
      const worker = job.accepted_applicant_wallet_id;
      const window = job.model_receipt?.window;
      if (!worker || typeof job.delivered_at !== 'number' || !window) {
        // Nothing to re-read (no worker, delivery or window on the job): the mark is cleared.
        await doc.ref.update({ model_receipt_refresh_at: FieldValue.delete() });
        continue;
      }
      const refreshed = await buildModelReceipt(deps.db, worker, { fromMs: window.from_ms, toMs: window.to_ms },
        job.model_receipt_pe_ids ?? null, nowMs);
      const applied = await deps.db.runTransaction(async (txn) => {
        const fresh = (await txn.get(doc.ref)).data() as typeof job | undefined;
        // A newer delivery carries its own window and mark; this read is for the one before it.
        if (!fresh || fresh.delivered_at !== job.delivered_at || fresh.model_receipt_refresh_at !== job.model_receipt_refresh_at) return false;
        txn.update(doc.ref, { model_receipt: refreshed, model_receipt_refresh_at: FieldValue.delete() });
        return true;
      });
      if (applied) report.refreshed++;
    } catch (err) {
      report.failures++;
      console.warn(`[model-receipt] refresh of ${doc.id} failed; it is read again on the next run:`, (err as Error).message);
    }
  }
  return report;
}
