/**
 * Draft a work receipt from the PEs this machine holds (docs/WORK_RECEIPTS.md).
 *
 * `draftReceipt` picks acts by date, project or id, groups them into lines by who saw them and what
 * they are, and keeps the whole draft in one private file. Nothing is sent to the relay except the
 * hashes of batches whose anchor this machine does not hold yet, and nothing is burned.
 * `receipt-publish.ts` takes it from there.
 *
 * The draft file (0600, `~/.provian/receipts/<receipt_id>.json`) holds the names, the notes, the
 * salts and the link key. None of those is ever sent anywhere.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import { atomicReplacePrivateFile } from './durable-private-file';
import { ProvianError } from './errors';
import { actLeafOf, actRecordOf, canonicalJson, merkleRootOf, merkleTreeOf, PE_V2_SCHEMA, type ActRecord } from './meter-wire';
import type { PeExportArchiveSource } from './meter/export';
import type { AcceptedBatch, MeterAnchorProofWire, PeChainRow, PeStore, ReceivedBatchProof, StoredPeV2 } from './meter/pe-store';
import { fetchBatchProofs, type BatchProofsFetch } from './meter/received-proofs';
import type { MeterTransport } from './meter/transport';
import { modelUsage, sumModelUsage, type ModelUsage } from './observer/model-usage';
import { recorder as installedRecorder, type ReceiptRecorder } from './receipt-recorder';
import {
  actPricingIsSealed, hideReceiptLines, receiptActsDigestOf, receiptLinesRootOf, receiptPrivateAad, receiptShapeError,
  receiptTextError, RECEIPT_MAX_ACTS, RECEIPT_MAX_ACTS_PER_LINE, RECEIPT_MAX_LINES, RECEIPT_SCHEMA,
  type Receipt, type ReceiptBatch, type ReceiptDraft, type ReceiptLine, type ReceiptMeasures, type ReceiptPrivate,
  type ReceiptPrivateText, type ReceiptWitness,
} from './receipt-wire';

/** The account of a draft made before this machine's first batch was accepted. */
export const NO_ACTOR = 'none';
export const RECEIPT_PAGE = 'https://provian.ai/receipt';
/** One upload to the relay is at most 200 kB, so an act that can't fit in one is left out. */
export const RECEIPT_PART_MAX_BYTES = 195_000;

export class ReceiptBuildError extends ProvianError {
  constructor(message: string, code: string) {
    super(message, code);
    this.name = 'ReceiptBuildError';
  }
}

// ─── the draft as it is kept ────────────────────────────────────────────────────

export interface SavedAct {
  /** Index into the draft's `batches`. */
  readonly batch: number;
  readonly act: ActRecord;
  readonly act_proof: readonly string[];
  readonly usage: ModelUsage | null;
}

/** A line's position is its number. A hidden line stays here in full, so the owner can reveal it later. */
export type SavedLine = { readonly salt: string; readonly hidden: boolean } & (
  | { readonly kind: 'work'; readonly witness: ReceiptWitness; /** Indexes into the draft's `acts`. */ readonly acts: readonly number[] }
  | { readonly kind: 'measure'; readonly from_ms: number; readonly to_ms: number; readonly measures: ReceiptMeasures; readonly tools?: readonly string[]; readonly models?: readonly string[] }
  | { readonly kind: 'note'; readonly text: string }
);

export interface ReceiptState {
  readonly v: 1;
  readonly receipt_id: string;
  /** What was asked for, hashed: the same request finds this draft again. */
  readonly request: string;
  readonly created_at_ms: number;
  readonly issuer: Receipt['issuer'];
  /** The issuer's account on the meter. */
  readonly actor_id: string;
  readonly scope: Receipt['scope'];
  readonly names: Omit<ReceiptPrivateText, 'notes'>;
  /** base64url, 32 bytes. It travels only in the link's fragment. */
  readonly link_key: string;
  readonly lines: readonly SavedLine[];
  readonly acts: readonly SavedAct[];
  readonly batches: readonly ReceiptBatch[];
  readonly left_out: readonly ReceiptLeftOut[];
  /** The receipt as it is signed: `lines` numbered, hidden, and the names encrypted. */
  readonly receipt: Receipt;
  /** Written before the burn is sent. `name` finds the same signed burn again; a burn made elsewhere has none. */
  readonly burn?: { readonly name: string | null; readonly tx_hash: string; readonly amount_atomic: string };
  readonly published_at_ms?: number;
  /** Provian refused some acts, so the lines were rebuilt and numbered again. The owner chose what to hide by the old numbers. */
  readonly renumbered?: true;
  /** Why this draft can never be published. */
  readonly closed?: string;
}

export function receiptsDir(home: string = homedir()): string {
  return path.join(home, '.provian', 'receipts');
}
export function receiptFile(receiptId: string, dir: string = receiptsDir()): string {
  if (!/^rcp_[0-9a-f]{32}$/.test(receiptId)) throw new ReceiptBuildError('a receipt id is rcp_ and 32 hex characters', 'RECEIPT_ID_MALFORMED');
  return path.join(dir, `${receiptId}.json`);
}
export function saveReceipt(state: ReceiptState, dir?: string): void {
  atomicReplacePrivateFile(receiptFile(state.receipt_id, dir), JSON.stringify(state));
}
export function loadReceipt(receiptId: string, dir?: string): ReceiptState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(receiptFile(receiptId, dir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const state = JSON.parse(raw) as ReceiptState;
  if (state.v !== 1 || state.receipt_id !== receiptId) throw new ReceiptBuildError(`the saved draft of ${receiptId} is damaged`, 'DRAFT_DAMAGED');
  return state;
}
/** Every readable draft here, newest first. A file that can't be read as one is skipped. */
export function listReceipts(dir: string = receiptsDir()): ReceiptState[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return files.filter((f) => /^rcp_[0-9a-f]{32}\.json$/.test(f)).flatMap((f) => {
    try {
      const state = loadReceipt(f.slice(0, -'.json'.length), dir);
      return state === null ? [] : [state];
    } catch {
      return [];
    }
  }).sort((a, b) => b.created_at_ms - a.created_at_ms);
}

// ─── the private part ───────────────────────────────────────────────────────────

export function sealReceiptText(linkKey: string, aad: string, text: unknown): ReceiptPrivate {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(linkKey, 'base64url'), iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const data = Buffer.concat([cipher.update(JSON.stringify(text), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { alg: 'A256GCM', iv: iv.toString('base64url'), ciphertext: data.toString('base64url') };
}

/** What a receipt's `private` or an answer's `sealed` says, or null when this key does not open it. */
export function openReceiptText(linkKey: string, aad: string, sealed: ReceiptPrivate): Record<string, unknown> | null {
  try {
    const data = Buffer.from(sealed.ciphertext, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(linkKey, 'base64url'), Buffer.from(sealed.iv, 'base64url'));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(data.subarray(data.length - 16));
    const text: unknown = JSON.parse(Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8'));
    return text !== null && typeof text === 'object' && !Array.isArray(text) ? text as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The link to give a client. Browsers keep the part after `#` to themselves. */
export function receiptLink(state: Pick<ReceiptState, 'receipt_id' | 'link_key'>): string {
  return `${RECEIPT_PAGE}?id=${state.receipt_id}#k=${state.link_key}`;
}

// ─── choosing acts ──────────────────────────────────────────────────────────────

const LEFT_OUT = {
  not_sent_yet: 'recorded here but not sent to Provian yet. They go in the next hourly batch; draft again after it',
  other_account: "another account's acts. A receipt holds only its issuer's own",
  not_checked_by_relay: 'recorded by Provian without checking them with anyone else, so no witness can be named',
  relay_did_not_confirm: 'Provian could not confirm who else saw them, so they were left out when publishing',
  proof_unavailable: 'this machine cannot rebuild the proof that they are in their batch',
  batch_no_longer_held: 'Provian no longer keeps the proof of their batch (it does for 30 days after the anchor) and this machine never saved it',
  archive_unavailable: 'kept in your PE Archive, which could not be opened from here',
  too_large: 'larger than one upload to Provian allows',
  not_found: 'not on this machine. A PE lives on the machine that recorded it',
} as const;
export type ReceiptLeftOutReason = keyof typeof LEFT_OUT;

export interface ReceiptLeftOut {
  readonly reason: ReceiptLeftOutReason;
  readonly count: number;
  readonly why: string;
  /** The first 20. */
  readonly pe_ids: readonly string[];
}

class LeftOut {
  private readonly ids = new Map<ReceiptLeftOutReason, string[]>();
  add(reason: ReceiptLeftOutReason, peId: string): void {
    const held = this.ids.get(reason);
    if (held === undefined) this.ids.set(reason, [peId]);
    else held.push(peId);
  }
  /** Every id named, once each. */
  all(): Set<string> {
    return new Set([...this.ids.values()].flat());
  }
  list(): ReceiptLeftOut[] {
    return [...this.ids].map(([reason, ids]) => ({ reason, count: ids.length, why: LEFT_OUT[reason], pe_ids: ids.slice(0, 20) }));
  }
}
export function leftOutOf(reason: ReceiptLeftOutReason, peIds: readonly string[]): ReceiptLeftOut {
  return { reason, count: peIds.length, why: LEFT_OUT[reason], pe_ids: peIds.slice(0, 20) };
}

/** Where the acts come from: every store on this machine, the paid Archive, and the relay's batch proofs. */
export interface ReceiptSource {
  /** The device in use first. */
  readonly stores: readonly PeStore[];
  readonly archive?: Pick<PeExportArchiveSource, 'pullDay'> | null;
  readonly batchProofs?: Pick<MeterTransport, 'getBatchProofs'> | null;
}

interface Found {
  readonly act: ActRecord;
  readonly act_proof: readonly string[];
  readonly batch: ReceiptBatch;
  readonly usage: ModelUsage | null;
}

type Wanted = (pe: { readonly pe_id: string; readonly timestamp: number }) => boolean;

/** The account this machine records for: the one its newest batch was accepted under. */
export async function receiptActorOf(stores: readonly PeStore[]): Promise<string | null> {
  for (const store of stores) {
    const known = (await store.listBatches({ includeTransit: false })).filter((b) => b.actor_id !== null);
    if (known.length > 0) return known.reduce((a, b) => (b.seq > a.seq ? b : a)).actor_id;
  }
  return null;
}

export const anchorOf = (a: Pick<MeterAnchorProofWire, 'day' | 'segment' | 'proof' | 'merkle_root'>): NonNullable<ReceiptBatch['anchor']> => ({
  day: a.day, ...(a.segment !== undefined ? { segment: a.segment } : {}), proof: a.proof.map((p) => p.toLowerCase()), merkle_root: a.merkle_root.toLowerCase(),
});

/** The models and tokens the owner's device recorded about one act. Read here, never sent with the act. */
function usageOf(pe: StoredPeV2): ModelUsage | null {
  const metadata = pe.metadata as { model_usage?: Partial<ModelUsage> } | null | undefined;
  const usage = metadata?.model_usage;
  return usage === undefined || usage === null ? null : modelUsage(Array.isArray(usage.models) ? usage.models : [], usage.input_tokens, usage.output_tokens);
}

async function rowsOf(store: PeStore): Promise<PeChainRow[]> {
  if (store.listChainRows) return store.listChainRows();
  return (await store.readPes(0, (await store.head()).count)).map((stored) => ({ kind: 'pe', index: stored.index, stored }));
}

/** This device's own chain: acts held here, and those dropped after their day was archived. */
async function ownActs(store: PeStore, wanted: Wanted, wantedStub: (stub: { pe_id: string; recorded_at_ms: number }) => boolean, source: ReceiptSource, left: LeftOut): Promise<Found[]> {
  const rows = await rowsOf(store);
  const held = new Map(rows.flatMap((r) => (r.kind === 'pe' ? [[r.index, r.stored.pe] as const] : [])));
  const selected = new Set([...held].filter(([, pe]) => wanted(pe)).map(([index]) => index));
  const found: Found[] = [];
  const batches = await store.listBatches({ includeTransit: false });
  const proofs = await store.listProofs();
  const sent = new Set<number>();
  const complete = (b: AcceptedBatch): b is AcceptedBatch & { acts_root: string; actor_id: string } => b.adopted !== true && b.acts_root !== null && b.actor_id !== null;
  for (const b of batches) {
    const mine: number[] = [];
    for (let i = b.first_index; i < b.first_index + b.count; i += 1) if (selected.has(i)) mine.push(i);
    if (mine.length === 0) continue;
    mine.forEach((i) => sent.add(i));
    if (!complete(b)) continue;
    const pes = Array.from({ length: b.count }, (_, at) => held.get(b.first_index + at));
    if (pes.some((pe) => pe === undefined)) continue;
    const tree = merkleTreeOf((pes as StoredPeV2[]).map((pe) => actLeafOf(actRecordOf(pe))));
    if (tree.root !== b.acts_root) continue;
    const proof = proofs.find((p) => p.verified && p.batch_hash === b.batch_hash && p.acts_root === b.acts_root && p.actor_id === b.actor_id);
    const batch: ReceiptBatch = {
      device_id: store.deviceId, actor_id: b.actor_id, seq: b.seq, batch_hash: b.batch_hash, acts_root: b.acts_root,
      ...(proof !== undefined ? { anchor: anchorOf(proof.anchor) } : {}),
    };
    for (const i of mine) {
      const pe = held.get(i) as StoredPeV2;
      found.push({ act: actRecordOf(pe), act_proof: tree.proofOf(i - b.first_index), batch, usage: usageOf(pe) });
      selected.delete(i);
    }
  }
  for (const i of selected) left.add(sent.has(i) ? 'proof_unavailable' : 'not_sent_yet', (held.get(i) as StoredPeV2).pe_id);

  const days = new Map<string, Extract<PeChainRow, { kind: 'pointer' }>['stub'][]>();
  for (const r of rows) {
    if (r.kind !== 'pointer' || !wantedStub(r.stub)) continue;
    const key = `${r.stub.wallet}\n${r.stub.day}`;
    days.set(key, [...(days.get(key) ?? []), r.stub]);
  }
  for (const stubs of days.values()) {
    const pulled = await source.archive?.pullDay(stubs[0].day, stubs[0].wallet);
    const entries = new Map(pulled?.ok === true
      ? pulled.payloads.filter((p) => p.device_id === store.deviceId).flatMap((p) => p.entries.map((e) => [e.index, e] as const)) : []);
    for (const stub of stubs) {
      const entry = entries.get(stub.index);
      if (entry === undefined || entry.pe.pe_hash !== stub.pe_hash) {
        left.add('archive_unavailable', stub.pe_id);
        continue;
      }
      if (!wanted(entry.pe)) continue;
      const { batch, acts_root, act_proof, anchor } = entry.inclusion;
      found.push({
        act: actRecordOf(entry.pe), act_proof, usage: usageOf(entry.pe),
        batch: { ...batch, acts_root, ...(anchor !== undefined ? { anchor: anchorOf(anchor) } : {}) },
      });
    }
  }
  return found;
}

/** Acts sealed to this account by someone else: the relay's own records, and the owner's other devices. */
async function receivedActs(source: ReceiptSource, wanted: Wanted, left: LeftOut): Promise<Found[]> {
  const kept = new Map<string, ReceivedBatchProof>();
  const items = [];
  for (const store of source.stores) {
    for (const p of await store.listReceivedProofs?.() ?? []) if (kept.get(p.batch_hash)?.anchored !== true) kept.set(p.batch_hash, p);
    for (const r of await store.listReceived()) if (r.pe.schema === PE_V2_SCHEMA && wanted(r.pe)) items.push(r);
  }
  const need = items.map((r) => r.batch_hash).filter((h) => kept.get(h)?.anchored !== true);
  const fetched = await askProofs(source, need);
  for (const [hash, proof] of fetched?.answers ?? []) kept.set(hash, proof);
  const found: Found[] = [];
  for (const r of items) {
    const record = kept.get(r.batch_hash);
    if (record === undefined) {
      left.add(fetched?.missing.has(r.batch_hash) === true ? 'batch_no_longer_held' : 'proof_unavailable', r.pe_id);
      continue;
    }
    const act = actRecordOf(r.pe);
    const leaf = actLeafOf(act);
    // A batch the relay recorded holds one act, so its leaf alone is the whole tree.
    const leaves = record.act_leaves ?? (merkleRootOf([leaf]) === record.acts_root ? [leaf] : []);
    const at = leaves.indexOf(leaf);
    if (at === -1) {
      left.add('proof_unavailable', r.pe_id);
      continue;
    }
    const { device_id, actor_id, seq, batch_hash, acts_root } = record;
    found.push({
      act, act_proof: merkleTreeOf(leaves).proofOf(at), usage: usageOf(r.pe as StoredPeV2),
      batch: { device_id, actor_id, seq, batch_hash, acts_root, ...(record.anchor !== null ? { anchor: anchorOf(record.anchor) } : {}) },
    });
  }
  return found;
}

async function askProofs(source: ReceiptSource, hashes: readonly string[]): Promise<BatchProofsFetch | null> {
  return hashes.length === 0 || !source.batchProofs ? null : fetchBatchProofs(source.batchProofs, hashes, Date.now());
}

const TX_EVENT = /^(?:chaintx:)?(?:\d+:)?0x[0-9a-f]{64}(?::\d+)?$/i;

/**
 * The witness this act can truthfully name, by the relay's own rules, or null when it has none. A
 * relay act whose check only the relay can see is called `relay`; publishing confirms or refuses it.
 */
export function receiptWitnessOf(act: ActRecord, deviceId: string): 'device' | 'hardware' | 'relay' | 'chain' | null {
  if (!deviceId.startsWith('relay:')) {
    const report = act.pricing.hardware_witness as { scheme?: unknown; assertion?: unknown } | null | undefined;
    // An assertion can be checked once only, and a readable act is shown without its report.
    return report !== undefined && report !== null && typeof report.scheme === 'string' && report.assertion === undefined && actPricingIsSealed(act) ? 'hardware' : 'device';
  }
  const metadata = (act.pricing.metadata ?? {}) as Record<string, unknown>;
  if (metadata.verified === false) return null;
  // A Solana transaction is named by its signature.
  if (metadata.verified === true && metadata.chain === 'solana' && typeof metadata.signature === 'string') return 'chain';
  const event = [metadata.canonical_event_id, metadata.tx_hash, metadata.txHash, metadata.transaction_hash, metadata.settlementTxHash].find((v) => typeof v === 'string' && v !== '');
  return metadata.verified === true && typeof event === 'string' && TX_EVENT.test(event) ? 'chain' : 'relay';
}

// ─── lines ──────────────────────────────────────────────────────────────────────

const salt = (): string => randomBytes(16).toString('hex');

/** Work lines for these acts: one per witness and type, at most 500 acts each, oldest first. */
export function groupWork(acts: readonly SavedAct[], entries: readonly { readonly at: number; readonly witness: ReceiptWitness }[]): Extract<SavedLine, { kind: 'work' }>[] {
  const groups = new Map<string, { witness: ReceiptWitness; acts: number[] }>();
  for (const { at, witness } of [...entries].sort((a, b) => acts[a.at].act.timestamp - acts[b.at].act.timestamp)) {
    const key = `${witness}\n${acts[at].act.action_type}`;
    const group = groups.get(key) ?? { witness, acts: [] };
    group.acts.push(at);
    groups.set(key, group);
  }
  return [...groups.values()].flatMap((g) => {
    const lines: Extract<SavedLine, { kind: 'work' }>[] = [];
    for (let i = 0; i < g.acts.length; i += RECEIPT_MAX_ACTS_PER_LINE) {
      lines.push({ kind: 'work', witness: g.witness, salt: salt(), hidden: false, acts: g.acts.slice(i, i + RECEIPT_MAX_ACTS_PER_LINE) });
    }
    return lines;
  });
}

function lineOf(line: SavedLine, n: number, acts: readonly SavedAct[]): ReceiptLine {
  const base = { n, salt: line.salt };
  if (line.kind === 'note') return { ...base, kind: 'note', witness: 'owner' };
  if (line.kind === 'measure') {
    const { from_ms, to_ms, measures, tools, models } = line;
    return { ...base, kind: 'measure', witness: 'recorder', from_ms, to_ms, measures, ...(tools !== undefined ? { tools } : {}), ...(models !== undefined ? { models } : {}) };
  }
  const own = line.acts.map((i) => acts[i]);
  const usage = sumModelUsage(own.map((a) => a.usage));
  const models = usage?.models.filter((m) => m.length <= 80) ?? [];
  const tokens = {
    ...(typeof usage?.input_tokens === 'number' ? { input_tokens: usage.input_tokens } : {}),
    ...(typeof usage?.output_tokens === 'number' ? { output_tokens: usage.output_tokens } : {}),
  };
  const detail = { ...(models.length > 0 ? { models } : {}), ...(Object.keys(tokens).length > 0 ? { measures: tokens } : {}) };
  return {
    ...base, kind: 'work', witness: line.witness, action_type: own[0].act.action_type, count: own.length,
    first_at_ms: own[0].act.timestamp, last_at_ms: own[own.length - 1].act.timestamp,
    acts_digest: receiptActsDigestOf(own.map((a) => a.act.pe_hash)),
    ...(Object.keys(detail).length > 0 ? { detail } : {}),
  };
}

/**
 * Write the receipt out of the draft: number the lines, hide the hidden ones, then encrypt the names
 * and the notes that are left. Every call encrypts under a fresh iv.
 */
export function sealDraft(state: Omit<ReceiptState, 'receipt'>): ReceiptState {
  const lines = state.lines.map((l, i) => lineOf(l, i + 1, state.acts));
  const whole: ReceiptDraft = {
    schema: RECEIPT_SCHEMA, receipt_id: state.receipt_id, issuer: state.issuer, issued_at_ms: state.created_at_ms, scope: state.scope,
    lines, hidden: [], lines_root: receiptLinesRootOf(lines, []),
  };
  const draft = hideReceiptLines(whole, state.lines.flatMap((l, i) => (l.hidden ? [i + 1] : [])));
  const text = privateTextOf(state);
  const receipt: Receipt = { ...draft, private: sealReceiptText(state.link_key, receiptPrivateAad(state.receipt_id), text) };
  const wrong = receiptTextError(draft, text) ?? receiptShapeError(receipt);
  if (wrong === 'private_text_malformed') throw new ReceiptBuildError('a name holds at most 200 characters and a note at most 2,000', 'TEXT_TOO_LONG');
  if (wrong === 'lines_malformed') throw new ReceiptBuildError(`nothing is left to show, or the receipt has more than ${RECEIPT_MAX_LINES} lines`, 'LINES_OUT_OF_RANGE');
  if (wrong !== null) throw new ReceiptBuildError(`this receipt is not valid: ${wrong}`, 'RECEIPT_INVALID');
  return { ...state, receipt };
}

function privateTextOf(state: Pick<ReceiptState, 'names' | 'lines'>): ReceiptPrivateText {
  const notes = Object.fromEntries(state.lines.flatMap((l, i) => (l.kind === 'note' && !l.hidden ? [[String(i + 1), l.text]] : [])));
  return { ...state.names, ...(Object.keys(notes).length > 0 ? { notes } : {}) };
}

/** The same draft with exactly these lines hidden. */
export function hideLines(state: ReceiptState, numbers: readonly number[]): ReceiptState {
  if (state.renumbered) throw new ReceiptBuildError(`Provian's check changed the lines of ${state.receipt_id}, so their numbers are not the ones you chose from. What you hid is still hidden. Run the command again without --hide, or draft a new receipt to hide something else`, 'LINES_RENUMBERED');
  const hide = new Set(numbers);
  const missing = [...hide].filter((n) => state.lines[n - 1] === undefined);
  if (missing.length > 0) throw new ReceiptBuildError(`there is no line ${missing.join(', ')} to hide; this receipt has ${state.lines.length}`, 'LINE_NOT_FOUND');
  return sealDraft({ ...state, lines: state.lines.map((l, i) => ({ ...l, hidden: hide.has(i + 1) })) });
}

// ─── drafting ───────────────────────────────────────────────────────────────────

export interface ReceiptRequest {
  /** Milliseconds. Every filter given must match. */
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly peIds?: readonly string[];
  /** A project from the recorder: its `prj_…` id, its name or one of its paths. */
  readonly project?: string;
  /** Names for the encrypted part. */
  readonly title?: string;
  readonly client?: string;
  readonly milestone?: string;
  /** The owner's own words, one line each. */
  readonly notes?: readonly string[];
  /** Figures to add as `measure` lines, beside what the recorder supplies. */
  readonly measures?: readonly { readonly fromMs: number; readonly toMs: number; readonly measures: ReceiptMeasures; readonly tools?: readonly string[]; readonly models?: readonly string[] }[];
  /** Add the recorder's figures for the period. A project's are always added. */
  readonly recorded?: boolean;
  /** Line numbers to hide. */
  readonly hide?: readonly number[];
}

export interface DraftReceiptOptions extends ReceiptRequest {
  readonly issuer: Receipt['issuer'];
  readonly source: ReceiptSource;
  /** Where drafts are kept (default `~/.provian/receipts`). */
  readonly dir?: string;
  readonly now?: number;
  readonly recorder?: ReceiptRecorder;
}

export function receiptRequestHash(issuer: Receipt['issuer'], request: ReceiptRequest): string {
  const { fromMs, toMs, peIds, project, title, client, milestone, notes, measures, recorded, hide } = request;
  return createHash('sha256').update(canonicalJson({ issuer: issuer.address, fromMs, toMs, peIds, project, title, client, milestone, notes, measures, recorded, hide })).digest('hex');
}

/** Draft a receipt, keep it in one private file and return it. Nothing is burned or published. */
export async function draftReceipt(options: DraftReceiptOptions): Promise<ReceiptState> {
  const now = options.now ?? Date.now();
  const { fromMs, peIds, source } = options;
  if (fromMs === undefined && options.toMs === undefined && peIds === undefined && options.project === undefined) {
    throw new ReceiptBuildError('say what the receipt covers: dates, a project or PE ids', 'NOTHING_SELECTED');
  }
  const toMs = options.toMs === undefined ? undefined : Math.min(options.toMs, now);
  if (fromMs !== undefined && fromMs > (toMs ?? now)) throw new ReceiptBuildError('the start is after the end', 'RANGE_BACKWARDS');
  const recorder = options.recorder ?? installedRecorder;
  const project = options.project === undefined ? null : projectOf(options.project, recorder);

  // Null until this machine's first batch is accepted: no act can be shown then, only figures and notes.
  const actor = await receiptActorOf(source.stores);
  const ids = peIds === undefined ? null : new Set(peIds);
  const projectIds = project === null ? null
    : new Set(recorder.recorderProjectActs({ projectRef: project.project_ref, ...(fromMs !== undefined ? { fromMs } : {}), ...(toMs !== undefined ? { toMs } : {}) }));
  const named = (id: string): boolean => (ids === null || ids.has(id)) && (projectIds === null || projectIds.has(id));
  const wanted: Wanted = (pe) => named(pe.pe_id) && pe.timestamp >= (fromMs ?? 0) && pe.timestamp <= (toMs ?? now);
  // A pointer says when the act was recorded, never earlier than it happened. Its own time is read once its day is back.
  const wantedStub = (stub: { pe_id: string; recorded_at_ms: number }): boolean => named(stub.pe_id) && stub.recorded_at_ms >= (fromMs ?? 0);

  const left = new LeftOut();
  const all: Found[] = [];
  for (const store of source.stores) all.push(...await ownActs(store, wanted, wantedStub, source, left));
  all.push(...await receivedActs(source, wanted, left));
  const seen = new Set<string>();
  const once = all.filter((f) => !seen.has(f.act.pe_hash) && seen.add(f.act.pe_hash));
  // A PE id is unique to a machine's store, so an id that turned up nowhere is not here.
  const met = new Set([...once.map((f) => f.act.pe_id), ...left.all()]);
  for (const id of ids ?? []) if (!met.has(id)) left.add('not_found', id);

  // The relay says which batches it still knows, and gives the anchor of any that landed since.
  const mine = once.filter((f) => f.batch.actor_id === actor || (left.add('other_account', f.act.pe_id), false));
  const open = [...new Set(mine.filter((f) => f.batch.anchor === undefined).map((f) => f.batch.batch_hash))];
  const proofs = await askProofs(source, open);
  const batches: ReceiptBatch[] = [];
  const batchAt = new Map<string, number>();
  const acts: SavedAct[] = [];
  const entries: { at: number; witness: ReceiptWitness }[] = [];
  for (const f of mine) {
    if (f.batch.anchor === undefined && proofs?.missing.has(f.batch.batch_hash) === true) {
      left.add('batch_no_longer_held', f.act.pe_id);
      continue;
    }
    const witness = receiptWitnessOf(f.act, f.batch.device_id);
    if (witness === null) {
      left.add('not_checked_by_relay', f.act.pe_id);
      continue;
    }
    const anchor = f.batch.anchor ?? proofs?.answers.get(f.batch.batch_hash)?.anchor ?? undefined;
    const batch: ReceiptBatch = { ...f.batch, ...(anchor ? { anchor: anchorOf(anchor) } : {}) };
    if (Buffer.byteLength(JSON.stringify([f.act, f.act_proof, batch])) + 1_000 > RECEIPT_PART_MAX_BYTES) {
      left.add('too_large', f.act.pe_id);
      continue;
    }
    let at = batchAt.get(batch.batch_hash);
    if (at === undefined) {
      at = batches.push(batch) - 1;
      batchAt.set(batch.batch_hash, at);
    }
    entries.push({ at: acts.push({ batch: at, act: f.act, act_proof: f.act_proof, usage: f.usage }) - 1, witness });
  }
  if (acts.length > RECEIPT_MAX_ACTS) {
    throw new ReceiptBuildError(`this covers ${acts.length} acts and a receipt holds ${RECEIPT_MAX_ACTS}; choose a shorter period or split it into two receipts`, 'TOO_MANY_ACTS');
  }

  const times = acts.map((a) => a.act.timestamp);
  const first = times.reduce((a, b) => Math.min(a, b), Infinity);
  const measured = [...(options.measures ?? [])];
  if (project !== null || options.recorded === true) {
    const m = recorder.recorderMeasures({ ...(project !== null ? { projectRef: project.project_ref } : {}), fromMs: fromMs ?? 1, toMs: toMs ?? now });
    // How much a person directed is only partly known when a tool's records don't say. The line has no way to say so, so it leaves it out.
    const partly = m.person_unknown.length > 0 ? ['person_messages', 'directed_share_bps'] : [];
    const measures = Object.fromEntries(Object.entries(m.measures).filter(([k, v]) => typeof v === 'number' && v > 0 && !partly.includes(k))) as ReceiptMeasures;
    if (Object.keys(measures).length > 0) measured.push({ fromMs: m.from_ms, toMs: m.to_ms, measures, tools: m.tools, models: m.models });
  }
  const labels = (v: readonly string[] | undefined): string[] | undefined => {
    const ok = (v ?? []).filter((x) => /^[\x20-\x7e]{1,80}$/.test(x)).slice(0, 20);
    return ok.length > 0 ? ok : undefined;
  };
  const lines: SavedLine[] = [
    ...groupWork(acts, entries),
    ...measured.map((m): SavedLine => {
      const tools = labels(m.tools);
      const models = labels(m.models);
      return { kind: 'measure', salt: salt(), hidden: false, from_ms: m.fromMs, to_ms: m.toMs, measures: m.measures, ...(tools ? { tools } : {}), ...(models ? { models } : {}) };
    }),
    ...(options.notes ?? []).map((text): SavedLine => ({ kind: 'note', salt: salt(), hidden: false, text })),
  ];
  if (lines.length === 0) {
    const why = left.list().map((l) => `${l.count} ${l.why}`).join('; ');
    throw new ReceiptBuildError(`there is nothing to put on this receipt${why ? `: ${why}` : '. No act on this machine matches'}`, 'NOTHING_TO_SHOW');
  }
  const names = {
    ...(options.title !== undefined ? { title: options.title } : {}), ...(project !== null ? { project: project.name } : {}),
    ...(options.client !== undefined ? { client: options.client } : {}), ...(options.milestone !== undefined ? { milestone: options.milestone } : {}),
  };
  const state = sealDraft({
    v: 1, receipt_id: `rcp_${randomBytes(16).toString('hex')}`, request: receiptRequestHash(options.issuer, options), created_at_ms: now,
    issuer: options.issuer, actor_id: actor ?? NO_ACTOR,
    scope: {
      kind: options.milestone !== undefined ? 'milestone' : project !== null ? 'project' : 'range',
      ...(project !== null ? { project_ref: project.project_ref } : {}),
      ...(options.milestone !== undefined ? { milestone_ref: `mil_${randomBytes(16).toString('hex')}` } : {}),
      from_ms: fromMs ?? Math.min(first, ...measured.map((m) => m.fromMs), toMs ?? now),
      to_ms: toMs ?? (ids !== null && times.length > 0 ? Math.max(times.reduce((a, b) => Math.max(a, b), 0), ...measured.map((m) => m.toMs)) : now),
    },
    names, link_key: randomBytes(32).toString('base64url'), lines, acts, batches, left_out: left.list(),
  });
  const hidden = options.hide !== undefined && options.hide.length > 0 ? hideLines(state, options.hide) : state;
  saveReceipt(hidden, options.dir);
  return hidden;
}

function projectOf(wanted: string, recorder: ReceiptRecorder): { project_ref: string; name: string } {
  const all = recorder.recorderProjects();
  if (all.length === 0) throw new ReceiptBuildError('no folder on this machine belongs to a project yet. Add one with `provian recorder project add <folder> --name "<project>"`, or use dates instead', 'RECORDER_NOT_SET_UP');
  const hits = all.filter((p) => p.project_ref === wanted || p.name === wanted || p.paths.includes(path.resolve(wanted)));
  if (hits.length === 1) return hits[0];
  throw new ReceiptBuildError(hits.length === 0
    ? `there is no project called ${wanted} here; there is ${all.map((p) => p.name).join(', ')}`
    : `${hits.length} projects are called ${wanted}; use the project id (${hits.map((p) => p.project_ref).join(', ')})`, 'PROJECT_NOT_FOUND');
}

// ─── the preview ────────────────────────────────────────────────────────────────

const WITNESS_WORDS: Readonly<Record<ReceiptWitness, string>> = {
  device: 'seen by the recording machine',
  hardware: 'seen by the recording machine, with a hardware report',
  relay: 'checked by Provian with someone else',
  chain: 'read from a public blockchain',
  recorder: "kept by the owner's own recorder; signed by the owner, not proven",
  owner: "the owner's own words",
};
const MEASURE_WORDS: readonly (readonly [keyof ReceiptMeasures, string])[] = [
  ['sessions', 'sessions'], ['model_responses', 'model responses'], ['input_tokens', 'input tokens'], ['output_tokens', 'output tokens'],
  ['commits', 'commits'], ['files_changed', 'files changed'], ['lines_added', 'lines added'], ['lines_removed', 'lines removed'], ['person_messages', 'messages from a person'],
];

const minute = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const span = (from: number, to: number): string => (minute(from) === minute(to) ? minute(from) : `${minute(from)} to ${minute(to)}`);
const whole = (n: number): string => n.toLocaleString('en-US');

function measureWords(m: ReceiptMeasures): string {
  const active = m.active_ms === undefined ? [] : [`${Math.floor(m.active_ms / 3_600_000)} h ${Math.floor(m.active_ms / 60_000) % 60} min active`];
  const directed = m.directed_share_bps === undefined ? [] : [`${m.directed_share_bps / 100}% directed by a person`];
  return [...active, ...MEASURE_WORDS.flatMap(([k, words]) => (m[k] === undefined ? [] : [`${whole(m[k] as number)} ${words}`])), ...directed].join(', ');
}

/** One line in plain words: what, how many, when and who saw it. */
export function receiptLineWords(line: ReceiptLine, note?: string): string {
  if (line.kind === 'note') return `Note${note !== undefined ? `: ${note}` : ''} (${WITNESS_WORDS.owner})`;
  if (line.kind === 'measure') return `${measureWords(line.measures)}, ${span(line.from_ms, line.to_ms)} (${WITNESS_WORDS.recorder})`;
  const what = line.action_type.replace(/[_:]+/g, ' ');
  return `${whole(line.count)} ${line.count === 1 ? 'act' : 'acts'} of ${what}, ${span(line.first_at_ms, line.last_at_ms)} (${WITNESS_WORDS[line.witness]})`;
}

export interface ReceiptPreviewLine {
  readonly n: number;
  readonly words: string;
  readonly witness: ReceiptWitness;
  readonly hidden: boolean;
  readonly salt: string;
  readonly line: ReceiptLine;
}

export interface ReceiptPreview {
  readonly receipt_id: string;
  readonly issuer: Receipt['issuer'];
  readonly scope: Receipt['scope'];
  readonly covers: string;
  readonly lines: readonly ReceiptPreviewLine[];
  readonly hidden_count: number;
  readonly acts: number;
  /** Visible acts whose day is not anchored on Base yet. The receipt shows as confirming until it is. */
  readonly acts_not_anchored_yet: number;
  readonly left_out: readonly ReceiptLeftOut[];
  /** What the link's holder reads and Provian never sees. */
  readonly private_text: ReceiptPrivateText;
}

export function receiptPreview(state: ReceiptState): ReceiptPreview {
  const visible = state.lines.flatMap((l) => (l.kind === 'work' && !l.hidden ? l.acts : []));
  return {
    receipt_id: state.receipt_id, issuer: state.issuer, scope: state.scope, covers: span(state.scope.from_ms, state.scope.to_ms),
    lines: state.lines.map((l, i) => {
      const line = lineOf(l, i + 1, state.acts);
      return { n: i + 1, words: receiptLineWords(line, l.kind === 'note' ? l.text : undefined), witness: line.witness, hidden: l.hidden, salt: l.salt, line };
    }),
    hidden_count: state.receipt.hidden.length, acts: visible.length,
    acts_not_anchored_yet: visible.filter((i) => state.batches[state.acts[i].batch].anchor === undefined).length,
    left_out: state.left_out, private_text: privateTextOf(state),
  };
}
