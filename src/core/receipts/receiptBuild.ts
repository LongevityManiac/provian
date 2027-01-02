/**
 * Draft a work receipt from the person's own records (docs/WORK_RECEIPTS.md). Pure: nothing is read,
 * sent or burned here. The grouping, the projection of an act and the link are the same as the SDK's
 * `receipt-build.ts`, so a receipt says the same thing whatever made it.
 *
 * The draft holds the names, the notes, the salts and the link key. None of them is ever sent.
 */
import { gcm } from '@noble/ciphers/aes';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import {
    actLeafOf, actRecordOf, batchLeafOf, verifyMerkleProofOf, type ActInclusionProof, type ActRecord, type PeV2,
} from '../meter/meter-wire';
import type { CollectedPes } from '../meter/phoneExport';
import type { ReceiptLinkRequest } from '../meter/receipt-request';
import {
    actPricingIsSealed, hideReceiptLines, receiptActsDigestOf, receiptLinesRootOf, receiptPrivateAad, receiptShapeError, receiptTextError,
    RECEIPT_MAX_ACTS, RECEIPT_MAX_ACTS_PER_LINE, RECEIPT_MAX_LINES, RECEIPT_SCHEMA,
    type Receipt, type ReceiptBatch, type ReceiptDraft, type ReceiptLine, type ReceiptMeasures, type ReceiptPrivate,
    type ReceiptPrivateText, type ReceiptWitness,
} from '../meter/receipt-wire';

export const RECEIPT_PAGE = 'https://provian.ai/receipt';
/** One upload to the relay is at most 200 kB, so an act that can't fit in one is left out. */
export const RECEIPT_PART_MAX_BYTES = 195_000;
export const RECEIPT_NAME_MAX = 200;
export const RECEIPT_NOTE_MAX = 2_000;

export type ReceiptProblem =
    | 'NOTHING_VISIBLE' | 'TOO_MANY_ACTS' | 'TOO_MANY_LINES' | 'TEXT_TOO_LONG' | 'RECEIPT_INVALID' | 'LINE_NOT_FOUND'
    | 'ACCOUNT_UNKNOWN' | 'DRAFT_CHANGED' | 'DRAFTS_UNREADABLE' | 'ASKED_UNKNOWN' | 'ASKED_PENDING';

export class ReceiptBuildError extends Error {
    constructor(readonly code: ReceiptProblem, detail: string = code) {
        super(detail);
        this.name = 'ReceiptBuildError';
    }
}

// ─── the draft as it is kept ────────────────────────────────────────────────────

/** Model ids and token counts a recorder observed. `null` counts are unknown, never zero. */
export interface ModelUsage {
    readonly models: readonly string[];
    readonly input_tokens: number | null;
    readonly output_tokens: number | null;
}

export interface SavedAct {
    /** Index into the draft's `batches`. */
    readonly batch: number;
    readonly act: ActRecord;
    readonly act_proof: readonly string[];
    readonly usage: ModelUsage | null;
}

/**
 * A line's position is its number. A hidden line stays here in full, so the owner can show it again.
 * `asked` marks one another app's request brought; the receipt itself does not say so.
 */
export type SavedLine = { readonly salt: string; readonly hidden: boolean; readonly asked?: true } & (
    | { readonly kind: 'work'; readonly witness: ReceiptWitness; /** Indexes into the draft's `acts`. */ readonly acts: readonly number[] }
    | { readonly kind: 'measure'; readonly from_ms: number; readonly to_ms: number; readonly measures: ReceiptMeasures; readonly models?: readonly string[] }
    | { readonly kind: 'note'; readonly text: string }
);
export type SavedWorkLine = Extract<SavedLine, { kind: 'work' }>;

export type ReceiptNames = Omit<ReceiptPrivateText, 'notes'>;

export type LeftOutReason =
    | 'not_sent_yet' | 'other_account' | 'not_checked_by_relay' | 'relay_did_not_confirm' | 'proof_unavailable' | 'batch_no_longer_held' | 'unreadable'
    | 'too_large';
export interface LeftOut { readonly reason: LeftOutReason; readonly count: number }

/** The app that asked for a receipt, and where its answer goes. Set when the draft is made and never changed. */
export interface ReceiptAsker {
    /** The app's own name for itself. Nobody checked it. */
    readonly app: string;
    /** The host the answer goes to. */
    readonly host: string;
    readonly return_url: string;
    readonly network_fee?: string;
    readonly state: string;
    /** The projects the person chose, which the app is told. Absent when the receipt takes everything in its dates. */
    readonly records?: readonly string[];
}

export interface ReceiptState {
    readonly v: 1;
    readonly receipt_id: string;
    readonly created_at_ms: number;
    readonly issuer: Receipt['issuer'];
    /** The issuer's account on the relay. */
    readonly actor_id: string;
    readonly scope: Receipt['scope'];
    readonly names: ReceiptNames;
    /** base64url, 32 bytes. It travels only in the link's fragment. */
    readonly link_key: string;
    readonly lines: readonly SavedLine[];
    readonly acts: readonly SavedAct[];
    readonly batches: readonly ReceiptBatch[];
    readonly left_out: readonly LeftOut[];
    readonly asker?: ReceiptAsker;
    /** The burn that publishes this receipt, written before it is sent. */
    readonly burn?: { readonly tx_hash: string; readonly amount_atomic: string };
    /** The receipt exactly as the owner signed it, for that burn. */
    readonly signed?: { readonly receipt: Receipt; readonly burn_tx: string; readonly signature: string };
    /** Set once a burn was made for this receipt or it was signed. From then on the person can't change it. */
    readonly fixed?: boolean;
    /** This receipt can never be published; its burn publishes the next one. */
    readonly burn_free?: boolean;
    readonly published?: { readonly at_ms: number; readonly status: 'confirming' | 'confirmed'; readonly digest: string };
}

// ─── bytes ──────────────────────────────────────────────────────────────────────

export function randomBytes(n: number): Uint8Array {
    return globalThis.crypto.getRandomValues(new Uint8Array(n));
}
export const randomHex = (n: number): string => bytesToHex(randomBytes(n));

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
export function toBase64Url(bytes: Uint8Array): string {
    const out: string[] = [];
    for (let i = 0; i < bytes.length; i += 3) {
        const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
        out.push(B64[n >> 18] + B64[(n >> 12) & 63] + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : '') + (i + 2 < bytes.length ? B64[n & 63] : ''));
    }
    return out.join('');
}
export function fromBase64Url(value: string): Uint8Array {
    if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) throw new Error('base64url_malformed');
    const out = new Uint8Array(Math.floor((value.length * 3) / 4));
    let bits = 0;
    let held = 0;
    let at = 0;
    for (const c of value) {
        held = ((held << 6) | B64.indexOf(c)) & 0xffffff;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[at] = (held >> bits) & 255;
            at += 1;
        }
    }
    return out;
}
export const byteLength = (value: unknown): number => utf8ToBytes(JSON.stringify(value)).length;

// ─── the private part ───────────────────────────────────────────────────────────

export function sealReceiptText(linkKey: string, aad: string, text: unknown): ReceiptPrivate {
    const iv = randomBytes(12);
    const sealed = gcm(fromBase64Url(linkKey), iv, utf8ToBytes(aad)).encrypt(utf8ToBytes(JSON.stringify(text)));
    return { alg: 'A256GCM', iv: toBase64Url(iv), ciphertext: toBase64Url(sealed) };
}

/** What a receipt's `private` or an answer's `sealed` says, or null when this key does not open it. */
export function openReceiptText(linkKey: string, aad: string, sealed: ReceiptPrivate): Record<string, unknown> | null {
    try {
        const plain = gcm(fromBase64Url(linkKey), fromBase64Url(sealed.iv), utf8ToBytes(aad)).decrypt(fromBase64Url(sealed.ciphertext));
        const text: unknown = JSON.parse(new TextDecoder().decode(plain));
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

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const TX_EVENT = /^(?:chaintx:)?(?:\d+:)?0x[0-9a-f]{64}(?::\d+)?$/i;
const LABEL = /^[\x20-\x7e]{1,80}$/;

/**
 * The witness this act can truthfully name, by the relay's own rules, or null when it has none. A
 * relay act whose check only the relay can see is called `relay`; publishing confirms or refuses it.
 */
export function receiptWitnessOf(act: ActRecord, deviceId: string): 'device' | 'hardware' | 'relay' | 'chain' | null {
    if (!deviceId.startsWith('relay:')) {
        const report = act.pricing.hardware_witness;
        // An assertion can be checked once only, and a readable act is shown without its report.
        return isRec(report) && typeof report.scheme === 'string' && report.assertion === undefined && actPricingIsSealed(act) ? 'hardware' : 'device';
    }
    const metadata = isRec(act.pricing.metadata) ? act.pricing.metadata : {};
    if (metadata.verified === false) return null;
    const event = [metadata.canonical_event_id, metadata.tx_hash, metadata.txHash, metadata.transaction_hash, metadata.settlementTxHash]
        .find((v) => typeof v === 'string' && v !== '');
    return metadata.verified === true && typeof event === 'string' && TX_EVENT.test(event) ? 'chain' : 'relay';
}

function usageFrom(raw: unknown): ModelUsage | null {
    if (!isRec(raw)) return null;
    const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1e12 ? v : null);
    const models = [...new Set((Array.isArray(raw.models) ? raw.models : [])
        .filter((m): m is string => typeof m === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/.test(m)))].slice(0, 8);
    const usage = { models, input_tokens: count(raw.input_tokens), output_tokens: count(raw.output_tokens) };
    return models.length > 0 || usage.input_tokens !== null || usage.output_tokens !== null ? usage : null;
}

/** The models and tokens the recording device observed. A chat keeps them beside its session figures. */
function usageOf(pe: PeV2): ModelUsage | null {
    const from = (v: unknown): ModelUsage | null => (isRec(v) ? usageFrom(v.model_usage) : null);
    return from(pe.metadata) ?? from(pe.ai_conversation_metadata);
}

/** The code project a record names, when it names one. */
export function projectNameOf(pe: PeV2): string | null {
    const repo = isRec(pe.metadata) ? pe.metadata.repo : undefined;
    return typeof repo === 'string' && repo.trim().length > 0 && repo.length <= RECEIPT_NAME_MAX ? repo.trim() : null;
}

/** Every project the collected records name, most used first. */
export function projectsIn(collected: Pick<CollectedPes, 'pes' | 'received'>): { readonly name: string; readonly count: number }[] {
    const counts = new Map<string, number>();
    for (const { pe } of [...collected.pes, ...collected.received]) {
        const name = projectNameOf(pe);
        if (name !== null) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
}

/** Which of the projects in the records a request names: the exact name, else the same name in other capitals. */
export function matchProjects(names: readonly string[], asked: readonly string[]): { readonly matched: string[]; readonly unmatched: string[] } {
    const matched = new Set<string>();
    const unmatched: string[] = [];
    for (const name of asked.map((a) => a.trim())) {
        const found = names.includes(name) ? [name] : names.filter((n) => n.toLowerCase() === name.toLowerCase());
        if (found.length === 0) unmatched.push(name);
        found.forEach((n) => matched.add(n));
    }
    return { matched: [...matched], unmatched };
}

function batchOf(inclusion: ActInclusionProof): ReceiptBatch {
    const { device_id, actor_id, seq, batch_hash } = inclusion.batch;
    const a = inclusion.anchor;
    return {
        device_id, actor_id, seq, batch_hash, acts_root: inclusion.acts_root,
        ...(a !== undefined ? {
            anchor: {
                day: a.day, ...(a.segment !== undefined ? { segment: a.segment } : {}),
                proof: a.proof.map((p) => p.toLowerCase()), merkle_root: a.merkle_root.toLowerCase(),
            },
        } : {}),
    };
}

/** The account the person's newest accepted batch was recorded under. */
export function accountIn(collected: Pick<CollectedPes, 'pes' | 'devices'>): string | null {
    const own = collected.pes.filter((l) => l.inclusion !== null && l.device_id === collected.devices[0]);
    return own.length === 0 ? null : own[own.length - 1].inclusion?.batch.actor_id ?? null;
}

/** What the relay said about batches whose day is not known here to be on Base. */
export interface OpenBatches {
    readonly missing: ReadonlySet<string>;
    readonly found: ReadonlyMap<string, {
        readonly batch_leaf: string;
        readonly anchor: { readonly day: string; readonly segment?: number; readonly proof: readonly string[]; readonly merkle_root: string } | null;
    }>;
}

/** A batch's place on Base, as a receipt writes it. */
export function receiptAnchorOf(a: { readonly day: string; readonly segment?: number; readonly proof: readonly string[]; readonly merkle_root: string }): NonNullable<ReceiptBatch['anchor']> {
    return { day: a.day, ...(a.segment !== undefined ? { segment: a.segment } : {}), proof: a.proof.map((p) => p.toLowerCase()), merkle_root: a.merkle_root.toLowerCase() };
}

// ─── lines ──────────────────────────────────────────────────────────────────────

const salt = (): string => randomHex(16);

/** Work lines for these acts: one per witness and type, at most 500 acts each, oldest first. */
export function groupWork(
    acts: readonly SavedAct[],
    entries: readonly { readonly at: number; readonly witness: ReceiptWitness }[],
): SavedWorkLine[] {
    const groups = new Map<string, { witness: ReceiptWitness; acts: number[] }>();
    for (const { at, witness } of [...entries].sort((a, b) => acts[a.at].act.timestamp - acts[b.at].act.timestamp)) {
        const key = `${witness}\n${acts[at].act.action_type}`;
        const group = groups.get(key) ?? { witness, acts: [] };
        group.acts.push(at);
        groups.set(key, group);
    }
    return [...groups.values()].flatMap((g) => {
        const lines: SavedWorkLine[] = [];
        for (let i = 0; i < g.acts.length; i += RECEIPT_MAX_ACTS_PER_LINE) {
            lines.push({ kind: 'work', witness: g.witness, salt: salt(), hidden: false, acts: g.acts.slice(i, i + RECEIPT_MAX_ACTS_PER_LINE) });
        }
        return lines;
    });
}

/** Sum for one line. A count is known only when every act knew it. */
function sumUsage(parts: readonly (ModelUsage | null)[]): ModelUsage | null {
    const known = parts.filter((p): p is ModelUsage => p !== null);
    if (known.length === 0) return null;
    const all = (k: 'input_tokens' | 'output_tokens'): number | null =>
        (known.length === parts.length && known.every((p) => p[k] !== null) ? known.reduce((s, p) => s + (p[k] ?? 0), 0) : null);
    return usageFrom({ models: known.flatMap((p) => p.models), input_tokens: all('input_tokens'), output_tokens: all('output_tokens') });
}

export function lineOf(line: SavedLine, n: number, acts: readonly SavedAct[]): ReceiptLine {
    const base = { n, salt: line.salt };
    if (line.kind === 'note') return { ...base, kind: 'note', witness: 'owner' };
    if (line.kind === 'measure') {
        const { from_ms, to_ms, measures, models } = line;
        return { ...base, kind: 'measure', witness: 'recorder', from_ms, to_ms, measures, ...(models !== undefined ? { models } : {}) };
    }
    const own = line.acts.map((i) => acts[i]);
    const usage = sumUsage(own.map((a) => a.usage));
    const models = (usage?.models ?? []).filter((m) => LABEL.test(m));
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

function privateTextOf(state: Pick<ReceiptState, 'names' | 'lines'>): ReceiptPrivateText {
    const names = Object.fromEntries(Object.entries(state.names).filter(([, v]) => typeof v === 'string' && v.trim() !== ''));
    const notes = Object.fromEntries(state.lines.flatMap((l, i) => (l.kind === 'note' && !l.hidden ? [[String(i + 1), l.text]] : [])));
    return { ...names, ...(Object.keys(notes).length > 0 ? { notes } : {}) };
}

/**
 * Write the receipt out of the draft: number the lines, hide the hidden ones, then encrypt the names
 * and the notes that are left. Every call encrypts under a fresh iv.
 */
export function sealDraft(state: Omit<ReceiptState, 'signed'>): Receipt {
    const lines = state.lines.map((l, i) => lineOf(l, i + 1, state.acts));
    if (lines.length > RECEIPT_MAX_LINES) throw new ReceiptBuildError('TOO_MANY_LINES');
    if (state.lines.every((l) => l.hidden)) throw new ReceiptBuildError('NOTHING_VISIBLE');
    const whole: ReceiptDraft = {
        schema: RECEIPT_SCHEMA, receipt_id: state.receipt_id, issuer: state.issuer, issued_at_ms: state.created_at_ms, scope: state.scope,
        lines, hidden: [], lines_root: receiptLinesRootOf(lines, []),
    };
    const draft = hideReceiptLines(whole, state.lines.flatMap((l, i) => (l.hidden ? [i + 1] : [])));
    const text = privateTextOf(state);
    const receipt: Receipt = { ...draft, private: sealReceiptText(state.link_key, receiptPrivateAad(state.receipt_id), text) };
    const wrong = receiptTextError(draft, text) ?? receiptShapeError(receipt);
    if (wrong === 'private_text_malformed' || wrong === 'private_malformed') throw new ReceiptBuildError('TEXT_TOO_LONG');
    if (wrong !== null) throw new ReceiptBuildError('RECEIPT_INVALID', wrong);
    return receipt;
}

// ─── drafting ───────────────────────────────────────────────────────────────────

export interface DraftRequest {
    readonly fromMs: number;
    readonly toMs: number;
    /** Only the acts that name this project. */
    readonly project?: string;
    /** Another app's request, with the projects the person chose for it. Without `records`, every act counts. */
    readonly asked?: { readonly request: ReceiptLinkRequest; readonly host: string; readonly records?: readonly string[] };
    /** Makes the receipt a milestone's. */
    readonly milestone?: string;
}

/** The projects the acts must name, or undefined when every act counts. */
const chosenProjects = (request: DraftRequest): readonly string[] | undefined =>
    request.asked?.records ?? (request.project !== undefined ? [request.project] : undefined);

/** The figures and notes a request brought, as lines the person can hide or remove. Nothing reaches past now. */
function askedLines(asked: DraftRequest['asked'], toMs: number): SavedLine[] {
    const base = { hidden: false, asked: true } as const;
    return [
        ...(asked?.request.figures ?? []).map((f): SavedLine => ({
            ...base, kind: 'measure', salt: salt(), from_ms: f.from_ms, to_ms: Math.min(f.to_ms, toMs), measures: f.measures,
            ...(f.models !== undefined ? { models: f.models } : {}),
        })),
        ...(asked?.request.notes ?? []).map((text): SavedLine => ({ ...base, kind: 'note', salt: salt(), text: text.trim() })),
    ];
}

/** A figure line for chats recorded before proof was on. It is recorded, never proven. */
function earlierWork(collected: Pick<CollectedPes, 'legacy'>, request: DraftRequest): SavedLine[] {
    if (chosenProjects(request) !== undefined) return [];
    const chats = collected.legacy.filter((l) => l.status === 'pre_meter').map((l) => l.record)
        .filter((r) => r.action_type === 'ai_conversation' && typeof r.timestamp === 'number'
            && r.timestamp >= request.fromMs && r.timestamp <= request.toMs);
    if (chats.length === 0) return [];
    const times = chats.map((r) => r.timestamp as number);
    const metas = chats.map((r) => (isRec(r.ai_conversation_metadata) ? r.ai_conversation_metadata : {}));
    const active = metas.reduce((s, m) => s + (typeof m.active_duration_ms === 'number' && m.active_duration_ms > 0 ? Math.floor(m.active_duration_ms) : 0), 0);
    const models = [...new Set(metas.flatMap((m) => usageFrom(m.model_usage)?.models ?? []))].filter((m) => LABEL.test(m)).slice(0, 20);
    return [{
        kind: 'measure', salt: salt(), hidden: false,
        from_ms: times.reduce((a, b) => Math.min(a, b)), to_ms: times.reduce((a, b) => Math.max(a, b)),
        measures: { sessions: chats.length, ...(active > 0 && Number.isSafeInteger(active) ? { active_ms: active } : {}) },
        ...(models.length > 0 ? { models } : {}),
    }];
}

/** Draft a receipt from the collected records. Every act kept has a proof that checks here. */
export function draftReceipt(input: {
    readonly collected: CollectedPes;
    readonly request: DraftRequest;
    readonly address: string;
    /** The person's account id, as the relay names it. */
    readonly actorId: string;
    readonly open: OpenBatches | null;
    readonly now: number;
}): ReceiptState {
    const { collected, request, actorId, open, now } = input;
    const toMs = Math.min(request.toMs, now);
    const only = chosenProjects(request);
    const left = new Map<LeftOutReason, number>();
    const leave = (reason: LeftOutReason, n = 1): void => { left.set(reason, (left.get(reason) ?? 0) + n); };
    const seen = new Set<string>();
    const batches: ReceiptBatch[] = [];
    const batchAt = new Map<string, number>();
    const acts: SavedAct[] = [];
    const entries: { at: number; witness: ReceiptWitness }[] = [];
    for (const line of [...collected.pes, ...collected.received]) {
        const { pe, inclusion, status } = line;
        if (seen.has(pe.pe_hash) || pe.timestamp < request.fromMs || pe.timestamp > toMs) continue;
        if (only !== undefined && !only.includes(projectNameOf(pe) ?? '')) continue;
        seen.add(pe.pe_hash);
        if (line.type === 'received' && inclusion === null && line.from_actor !== actorId && !line.from_device.startsWith('relay:')) {
            leave('other_account');
            continue;
        }
        if (inclusion === null) {
            leave(status === 'not_batched_yet' ? 'not_sent_yet' : 'proof_unavailable');
            continue;
        }
        if (inclusion.batch.actor_id !== actorId) {
            leave('other_account');
            continue;
        }
        const act = actRecordOf(pe);
        if (!verifyMerkleProofOf(actLeafOf(act), [...inclusion.act_proof], inclusion.acts_root)) {
            leave('proof_unavailable');
            continue;
        }
        let batch = batchOf(inclusion);
        if (batch.anchor === undefined) {
            const record = open?.found.get(batch.batch_hash);
            if (open?.missing.has(batch.batch_hash) || (record !== undefined && record.batch_leaf !== batchLeafOf(batch))) {
                leave('batch_no_longer_held');
                continue;
            }
            if (record?.anchor) {
                batch = { ...batch, anchor: receiptAnchorOf(record.anchor) };
            }
        }
        const witness = receiptWitnessOf(act, batch.device_id);
        if (witness === null) {
            leave('not_checked_by_relay');
            continue;
        }
        if (byteLength([act, inclusion.act_proof, batch]) + 1_000 > RECEIPT_PART_MAX_BYTES) {
            leave('too_large');
            continue;
        }
        let at = batchAt.get(batch.batch_hash);
        if (at === undefined) {
            at = batches.push(batch) - 1;
            batchAt.set(batch.batch_hash, at);
        }
        entries.push({ at: acts.push({ batch: at, act, act_proof: [...inclusion.act_proof], usage: usageOf(pe) }) - 1, witness });
    }
    if (acts.length > RECEIPT_MAX_ACTS) throw new ReceiptBuildError('TOO_MANY_ACTS', String(acts.length));
    const unreadable = collected.incomplete.filter((x) => /^(pe|received|archive|mailbox)/.test(x.what)).length;
    if (unreadable > 0) leave('unreadable', unreadable);

    const { asked } = request;
    const lines: SavedLine[] = [...groupWork(acts, entries), ...earlierWork(collected, { ...request, toMs }), ...askedLines(asked, toMs)];
    const names: ReceiptNames = asked === undefined ? {
        ...(request.project !== undefined ? { project: request.project } : {}),
        ...(request.milestone !== undefined ? { milestone: request.milestone } : {}),
    } : Object.fromEntries((['title', 'project', 'client', 'milestone'] as const).flatMap((k) => {
        const name = asked.request[k]?.trim() ?? '';
        return name === '' ? [] : [[k, name]];
    }));
    // A receipt is a project's only when its work was chosen by project.
    const ofProject = only !== undefined && (only.length > 0 || names.project !== undefined);
    return {
        v: 1, receipt_id: `rcp_${randomHex(16)}`, created_at_ms: now,
        issuer: { kind: 'person', address: input.address.toLowerCase() }, actor_id: actorId,
        scope: {
            kind: names.milestone !== undefined ? 'milestone' : ofProject ? 'project' : 'range',
            ...(ofProject ? { project_ref: `prj_${randomHex(16)}` } : {}),
            ...(names.milestone !== undefined ? { milestone_ref: `mil_${randomHex(16)}` } : {}),
            from_ms: Math.max(1, request.fromMs), to_ms: toMs,
        },
        names,
        ...(asked !== undefined ? {
            asker: {
                app: asked.request.app, host: asked.host, return_url: asked.request.return_url, state: asked.request.state,
                ...(asked.request.network_fee !== undefined ? { network_fee: asked.request.network_fee } : {}),
                ...(asked.records !== undefined ? { records: asked.records } : {}),
            },
        } : {}),
        link_key: toBase64Url(randomBytes(32)), lines, acts, batches,
        left_out: [...left].map(([reason, count]) => ({ reason, count })),
    };
}

// ─── editing ────────────────────────────────────────────────────────────────────

/** A receipt the relay may already hold is never changed: an earlier try may have published it without the app hearing so. */
function edited(state: ReceiptState, change: Partial<ReceiptState>): ReceiptState {
    if (state.fixed === true) throw new Error('receipt_fixed');
    return { ...state, ...change };
}
export function setNames(state: ReceiptState, names: ReceiptNames): ReceiptState {
    return edited(state, { names });
}
export function setHidden(state: ReceiptState, n: number, hidden: boolean): ReceiptState {
    if (state.lines[n - 1] === undefined) throw new ReceiptBuildError('LINE_NOT_FOUND');
    return edited(state, { lines: state.lines.map((l, i) => (i === n - 1 ? { ...l, hidden } : l)) });
}
export function addNote(state: ReceiptState, text: string): ReceiptState {
    const words = text.trim();
    if (words === '') return state;
    if (words.length > RECEIPT_NOTE_MAX) throw new ReceiptBuildError('TEXT_TOO_LONG');
    if (state.lines.length >= RECEIPT_MAX_LINES) throw new ReceiptBuildError('TOO_MANY_LINES');
    return edited(state, { lines: [...state.lines, { kind: 'note', salt: salt(), hidden: false, text: words }] });
}
/** Take back a note. Recorded lines can only be hidden, and a hidden line is always counted. */
export function removeNote(state: ReceiptState, n: number): ReceiptState {
    if (state.lines[n - 1]?.kind !== 'note') throw new ReceiptBuildError('LINE_NOT_FOUND');
    return edited(state, { lines: state.lines.filter((_, i) => i !== n - 1) });
}
/** The same draft with other work lines, after the relay refused a witness by name. It has to be signed again. */
export function replaceWork(state: ReceiptState, work: readonly SavedWorkLine[], leftOut: number): ReceiptState {
    const before = state.left_out.find((l) => l.reason === 'relay_did_not_confirm')?.count ?? 0;
    const { signed: _signed, ...rest } = state;
    return {
        ...rest,
        lines: [...work, ...state.lines.filter((l) => l.kind !== 'work' || l.hidden)],
        left_out: leftOut === 0 ? state.left_out
            : [...state.left_out.filter((l) => l.reason !== 'relay_did_not_confirm'), { reason: 'relay_did_not_confirm', count: before + leftOut }],
    };
}

export const hiddenCount = (state: Pick<ReceiptState, 'lines'>): number => state.lines.filter((l) => l.hidden).length;
/** Visible acts whose day is not on Base yet. The receipt shows as confirming until it is. */
export function actsNotAnchored(state: Pick<ReceiptState, 'lines' | 'acts' | 'batches'>): number {
    return state.lines.flatMap((l) => (l.kind === 'work' && !l.hidden ? l.acts : []))
        .filter((i) => state.batches[state.acts[i].batch].anchor === undefined).length;
}
