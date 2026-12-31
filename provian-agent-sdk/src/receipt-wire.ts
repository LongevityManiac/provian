/**
 * WORK RECEIPT FORMAT (`provian.receipt.v1`): the one definition of a receipt, its digest, its
 * evidence file and every rule a verifier applies.
 *
 * This is the one definition. The relay and the app keep byte-identical copies in `core/meter/`
 * (`scripts/check-pe-export-wire-parity.sh`). It is pure: no I/O, no clock, no randomness. Signature
 * checks and the Base reads are handed in, so the same rules run in a browser, on a phone and in a
 * terminal.
 *
 * WHAT EACH THING IS
 * receipt  — what the owner signs: a scope, numbered lines, and a commitment for each hidden line.
 * line     — `work` (acts anchored on Base), `measure` (figures the owner's recorder kept, never
 *            anchored) or `note` (the owner's own words). Every line names its witness.
 * private  — the project's name, the client's name and the notes, encrypted under a key that
 *            travels only in the link's fragment or in the owner's own file. The relay never has it.
 * evidence — one file with everything a check needs.
 */
import {
  actLeafOf,
  batchLeafOf,
  canonicalJson,
  merkleRootOf,
  sha256HexOfText,
  verifyMerkleProofOf,
  type ActRecord,
} from './meter-wire';
import {
  anchoredLeafOf,
  decodeGetBatch,
  foldAnchorProof,
  getBatchCalldata,
  meterAnchorBatchIdOf,
  PE_EXPORT_BASE_CHAIN_ID,
  PE_EXPORT_PE_ANCHOR,
  type EthCall,
} from './pe-export-wire';

export const RECEIPT_SCHEMA = 'provian.receipt.v1';
export const RECEIPT_EVIDENCE_SCHEMA = 'provian.receipt-evidence.v1';
export const RECEIPT_SPEC_URL = 'https://provian.ai/docs-md/work-receipts.md';
/** `typ` of the relay's statement that it published this receipt against one burn. */
export const RECEIPT_STATEMENT_TYP = 'provian-work-receipt+jwt';
/** `typ` of the relay's statement that a client answered a receipt from an email it confirmed. */
export const RECEIPT_ANSWER_TYP = 'provian-receipt-answer+jwt';
export const RECEIPT_ISS = 'https://provian.ai';
export const RECEIPT_MAX_LINES = 400;
export const RECEIPT_MAX_ACTS = 5_000;
export const RECEIPT_MAX_ACTS_PER_LINE = 500;
export const RECEIPT_MAX_ANSWERS = 200;
/** Longest encrypted part, in base64url characters. */
export const RECEIPT_MAX_PRIVATE_CHARS = 65_536;
/** Longest receipt, in characters of canonical JSON, so publishing one is a single small request. */
export const RECEIPT_MAX_CHARS = 180_000;

const DIGEST_DOMAIN = 'provian.receipt.v1\n';
const LINE_DOMAIN = 'provian.receipt.line.v1\n';
const REDACTED_DOMAIN = 'provian.receipt.redacted.v1\n';
const EMAIL_DOMAIN = 'provian.receipt.email.v1\n';
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const ROOT = /^0x[0-9a-f]{64}$/;
const TX = /^0x[0-9a-f]{64}$/;
const LABEL = /^[\x20-\x7e]{1,80}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Who saw it. `device` and `hardware`: the machine that recorded the act, as it happened. `relay`:
 * Provian's relay checked it with a third party (a code host, a merchant, a gate). `chain`: read
 * from a blockchain. These four appear on `work` lines. The evidence shows which side recorded an
 * act (a relay batch's `device_id` starts `relay:`), and Provian's statement says the relay checked
 * the rest: the hardware report, and that a `chain` act was read from a chain.
 * `recorder`: figures kept on the owner's own machine. `owner`: the owner says so.
 */
export const RECEIPT_WITNESSES = ['device', 'hardware', 'relay', 'chain', 'recorder', 'owner'] as const;
export type ReceiptWitness = typeof RECEIPT_WITNESSES[number];
export const RECEIPT_WORK_WITNESSES: readonly ReceiptWitness[] = ['device', 'hardware', 'relay', 'chain'];

/** Figures a recorder keeps. Every value is a non-negative whole number. */
export const RECEIPT_MEASURES = [
  'active_ms', 'sessions', 'model_responses', 'input_tokens', 'output_tokens', 'commits',
  'files_changed', 'lines_added', 'lines_removed', 'person_messages', 'directed_share_bps',
] as const;
export type ReceiptMeasure = typeof RECEIPT_MEASURES[number];
export type ReceiptMeasures = Partial<Record<ReceiptMeasure, number>>;

interface LineBase {
  /** Position in the receipt as first written, from 1. Hidden lines leave a gap. */
  readonly n: number;
  /** 32 hex characters, random. Keeps a hidden line's commitment unguessable. */
  readonly salt: string;
  readonly witness: ReceiptWitness;
}

/** Acts of one type under one witness. The evidence holds each act and its proof. */
export interface WorkLine extends LineBase {
  readonly kind: 'work';
  readonly action_type: string;
  readonly count: number;
  readonly first_at_ms: number;
  readonly last_at_ms: number;
  /** Merkle root over the acts' `pe_hash` values, sorted. */
  readonly acts_digest: string;
  /** What the owner's device recorded about these acts. Signed by the owner, not anchored. */
  readonly detail?: {
    readonly tools?: readonly string[];
    readonly models?: readonly string[];
    readonly measures?: ReceiptMeasures;
  };
}

export interface MeasureLine extends LineBase {
  readonly kind: 'measure';
  readonly witness: 'recorder';
  readonly from_ms: number;
  readonly to_ms: number;
  readonly measures: ReceiptMeasures;
  readonly tools?: readonly string[];
  readonly models?: readonly string[];
}

/** The text is in the private part, under this line's number. */
export interface NoteLine extends LineBase {
  readonly kind: 'note';
  readonly witness: 'owner';
}

export type ReceiptLine = WorkLine | MeasureLine | NoteLine;

export interface ReceiptPrivate {
  readonly alg: 'A256GCM';
  /** base64url, 12 bytes. */
  readonly iv: string;
  /** base64url ciphertext with its 16-byte tag. The additional data is the receipt id. */
  readonly ciphertext: string;
}

/** What `private` decrypts to. */
export interface ReceiptPrivateText {
  readonly title?: string;
  readonly project?: string;
  readonly client?: string;
  readonly milestone?: string;
  /** Line number to the owner's own words about it. */
  readonly notes?: Readonly<Record<string, string>>;
}

export interface Receipt {
  readonly schema: typeof RECEIPT_SCHEMA;
  /** `rcp_` and 32 random hex characters. */
  readonly receipt_id: string;
  readonly issuer: { readonly kind: 'person' | 'agent'; readonly address: string };
  readonly issued_at_ms: number;
  readonly scope: {
    readonly kind: 'project' | 'range' | 'milestone';
    /** Opaque ids: `prj_` / `mil_` and 32 random hex characters. Names are in the private part. */
    readonly project_ref?: string;
    readonly milestone_ref?: string;
    readonly from_ms: number;
    readonly to_ms: number;
  };
  readonly lines: readonly ReceiptLine[];
  /** One entry per hidden line: its number and its commitment. Nothing else about it. */
  readonly hidden: readonly { readonly n: number; readonly leaf: string }[];
  /** Merkle root over every line's leaf, hidden ones included, in line order. */
  readonly lines_root: string;
  /** Always present, so every receipt has a link key; with nothing to name it holds `{}`. */
  readonly private: ReceiptPrivate;
}

/** A receipt before its private part is encrypted. Lines are hidden at this stage. */
export type ReceiptDraft = Omit<Receipt, 'private'>;

export interface ReceiptSignature {
  readonly scheme: 'eip191_secp256k1';
  readonly address: string;
  readonly value: string;
}

export interface ReceiptBurn {
  readonly chain_id: number;
  readonly token: string;
  readonly tx_hash: string;
  readonly from: string;
  readonly amount_atomic: string;
}

/** One batch the acts sit in, with its path to the root on Base once the day is anchored. */
export interface ReceiptBatch {
  readonly device_id: string;
  readonly actor_id: string;
  readonly seq: number;
  readonly batch_hash: string;
  readonly acts_root: string;
  readonly anchor?: {
    readonly day: string;
    readonly segment?: number;
    readonly proof: readonly string[];
    readonly merkle_root: string;
  };
}

/**
 * An act shown without its pricing inputs, because they were recorded in the clear (a commit the
 * relay witnessed names its repository, for example). The leaf still proves the act is in its batch;
 * Provian's statement covers what the leaf hides.
 */
export interface RedactedAct {
  readonly leaf: string;
  readonly pe_hash: string;
  readonly action_type: string;
  readonly timestamp: number;
}

export interface ReceiptAct {
  /** The line this act belongs to. */
  readonly n: number;
  /** Index into `batches`. */
  readonly batch: number;
  /** Exactly one of `act` and `redacted`. */
  readonly act?: ActRecord;
  readonly redacted?: RedactedAct;
  readonly act_proof: readonly string[];
}

/** A client's answer: Provian's signed statement of it, and the words only the link opens. */
export interface ReceiptAnswerEntry {
  /** Compact JWS, `typ` {@link RECEIPT_ANSWER_TYP}. */
  readonly statement: string;
  readonly sealed: ReceiptPrivate;
}

export interface ReceiptEvidence {
  readonly schema: typeof RECEIPT_EVIDENCE_SCHEMA;
  readonly spec: string;
  readonly receipt: Receipt;
  readonly digest: string;
  readonly signature: ReceiptSignature;
  readonly burn: ReceiptBurn;
  readonly batches: readonly ReceiptBatch[];
  readonly acts: readonly ReceiptAct[];
  /** Compact JWS, `typ` {@link RECEIPT_STATEMENT_TYP}. */
  readonly statement: string;
  /** The answers this file carries. A file can be older than the latest answer. */
  readonly answers: readonly ReceiptAnswerEntry[];
  /** The Ed25519 public keys (JWK) that signed the statement and the answers. */
  readonly keys: readonly Readonly<Record<string, unknown>>[];
}

/** The statement's payload. It never expires. */
export interface ReceiptStatement {
  readonly iss: typeof RECEIPT_ISS;
  readonly receipt_id: string;
  readonly digest: string;
  readonly issuer: string;
  readonly burn_tx: string;
  /** The PVT contract that ran the burn, lowercase. */
  readonly burn_token: string;
  readonly burn_atomic: string;
  readonly published_at_ms: number;
  /** The issuer's own account. A receipt holds one account's acts and never joins two. */
  readonly actor_id: string;
  /** {@link receiptRedactedDigestOf} over the redacted acts, or null when there are none. */
  readonly redacted_digest: string | null;
}

export type ReceiptAnswerKind = 'approved' | 'milestone_accepted' | 'questioned';

/** A client's answer. The relay sent a code to the address and got it back; no app vouched. */
export interface ReceiptAnswer {
  readonly iss: typeof RECEIPT_ISS;
  readonly answer_id: string;
  readonly receipt_id: string;
  readonly digest: string;
  readonly answer: ReceiptAnswerKind;
  /** Lines a question is about. */
  readonly lines?: readonly number[];
  /** {@link receiptEmailCommitmentOf} over the address the relay confirmed. The address is sealed. */
  readonly email_commitment: string;
  /** {@link receiptSealedDigestOf} over the entry's `sealed`. */
  readonly sealed_digest: string;
  readonly answered_at_ms: number;
}

/** What an answer's `sealed` decrypts to. The client's browser writes it. */
export interface ReceiptAnswerText {
  readonly email: string;
  /** 32 hex characters, random. */
  readonly email_salt: string;
  readonly text?: string;
}

// ─── building ───────────────────────────────────────────────────────────────────

export function receiptLineLeafOf(line: ReceiptLine): string {
  return sha256HexOfText(LINE_DOMAIN + canonicalJson(line));
}

export function receiptActsDigestOf(peHashes: readonly string[]): string {
  return merkleRootOf([...peHashes].sort());
}

export function receiptRedactedDigestOf(redacted: readonly RedactedAct[]): string | null {
  if (redacted.length === 0) return null;
  const sorted = [...redacted].sort((a, b) => (a.pe_hash < b.pe_hash ? -1 : 1));
  return sha256HexOfText(REDACTED_DOMAIN + canonicalJson(sorted));
}

/** Whoever holds the link reads the address and its salt, and can match them to this. */
export function receiptEmailCommitmentOf(email: string, saltHex: string): string {
  return sha256HexOfText(`${EMAIL_DOMAIN}${saltHex}\n${email.trim().toLowerCase()}`);
}

export function receiptSealedDigestOf(sealed: ReceiptPrivate): string {
  return sha256HexOfText(canonicalJson(sealed));
}

/** Additional data for {@link Receipt.private} and for an answer's `sealed`. */
export function receiptPrivateAad(receiptId: string): string {
  return receiptId;
}
export function receiptAnswerAad(receiptId: string): string {
  return `${receiptId}\nanswer`;
}

/**
 * True when an act's pricing inputs are sealed. Anything else is shown redacted. A `hardware_witness`
 * stays readable, because anyone may check it: it holds a machine's public report and no content.
 */
export function actPricingIsSealed(act: ActRecord): boolean {
  const pricing: unknown = act.pricing;
  if (!isRec(pricing) || !onlyKeys(pricing, ['private_pricing', 'hardware_witness', 'detail_hash'])) return false;
  const box = pricing.private_pricing;
  return isRec(box) && onlyKeys(box, ['schema', 'nonce', 'data']) && isStr(box.schema, /^[a-z0-9./-]{1,64}$/)
    && isStr(box.nonce, /^[0-9a-f]{24}$/) && typeof box.data === 'string' && box.data.length >= 32 && /^[0-9a-f]*$/.test(box.data)
    && (pricing.detail_hash === undefined || isStr(pricing.detail_hash, HEX64));
}

export function redactAct(act: ActRecord): RedactedAct {
  return { leaf: actLeafOf(act), pe_hash: act.pe_hash, action_type: act.action_type, timestamp: act.timestamp };
}

/** Root over all lines in line order, hidden ones by their commitment. */
export function receiptLinesRootOf(
  lines: readonly ReceiptLine[],
  hidden: Receipt['hidden'],
): string {
  const leaves = [...lines.map((l) => ({ n: l.n, leaf: receiptLineLeafOf(l) })), ...hidden]
    .sort((a, b) => a.n - b.n);
  return merkleRootOf(leaves.map((l) => l.leaf));
}

export function receiptDigestOf(receipt: Receipt): string {
  return sha256HexOfText(DIGEST_DOMAIN + canonicalJson(receipt));
}

/** The exact text the owner's wallet signs (EIP-191). It names the receipt and the one burn. */
export function receiptSigningText(receipt: Receipt, burnTxHash: string): string {
  return [
    'Provian work receipt',
    `Receipt: ${receipt.receipt_id}`,
    `Digest: sha256:${receiptDigestOf(receipt)}`,
    `Burn: ${burnTxHash.toLowerCase()} on Base`,
  ].join('\n');
}

/**
 * Move lines into `hidden`. It takes a draft, before the private part is encrypted: write that part
 * afterwards, without the hidden lines' notes ({@link receiptTextError} checks it).
 */
export function hideReceiptLines(draft: ReceiptDraft, numbers: readonly number[]): ReceiptDraft {
  if ('private' in draft) throw new Error('receipt_already_sealed');
  const hide = new Set(numbers);
  const gone = draft.lines.filter((l) => hide.has(l.n));
  if (gone.length !== hide.size) throw new Error('receipt_line_not_found');
  return {
    ...draft,
    lines: draft.lines.filter((l) => !hide.has(l.n)),
    hidden: [...draft.hidden, ...gone.map((l) => ({ n: l.n, leaf: receiptLineLeafOf(l) }))]
      .sort((a, b) => a.n - b.n),
  };
}

/** Null when the private text fits the receipt: known fields only, and notes only for visible note lines. */
export function receiptTextError(receipt: ReceiptDraft, text: unknown): string | null {
  if (!isRec(text) || !onlyKeys(text, ['title', 'project', 'client', 'milestone', 'notes'])) return 'private_text_malformed';
  const { notes, ...names } = text;
  if (Object.values(names).some((v) => typeof v !== 'string' || v.length > 200)) return 'private_text_malformed';
  if (notes === undefined) return null;
  if (!isRec(notes) || Object.values(notes).some((v) => typeof v !== 'string' || v.length > 2_000)) return 'private_text_malformed';
  const noteLines = new Set(receipt.lines.filter((l) => l.kind === 'note').map((l) => String(l.n)));
  return Object.keys(notes).every((n) => noteLines.has(n)) ? null : 'note_without_line';
}

// ─── shape ──────────────────────────────────────────────────────────────────────

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);
const isWhole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isTime = (v: unknown): v is number => isWhole(v) && v > 0;
const isStr = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v);
const onlyKeys = (v: Rec, keys: readonly string[]): boolean => Object.keys(v).every((k) => keys.includes(k));

/** True for a well-formed `private` or `sealed` value: ciphertext in the published shape, nothing else. */
export function receiptSealedOk(v: unknown): v is ReceiptPrivate {
  return isRec(v) && onlyKeys(v, ['alg', 'iv', 'ciphertext']) && v.alg === 'A256GCM'
    && isStr(v.iv, B64URL) && v.iv.length === 16
    && isStr(v.ciphertext, B64URL) && v.ciphertext.length <= RECEIPT_MAX_PRIVATE_CHARS;
}

const isActionType = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128;

function labelsOk(v: unknown): boolean {
  return v === undefined || (Array.isArray(v) && v.length > 0 && v.length <= 20 && v.every((x) => isStr(x, LABEL)));
}

function measuresOk(v: unknown): boolean {
  return isRec(v) && Object.keys(v).length > 0 && onlyKeys(v, RECEIPT_MEASURES)
    && Object.values(v).every(isWhole)
    && (v.directed_share_bps === undefined || (v.directed_share_bps as number) <= 10_000);
}

function lineError(raw: unknown): string | null {
  if (!isRec(raw) || !isWhole(raw.n) || raw.n < 1 || !isStr(raw.salt, HEX32)) return 'line_malformed';
  const base = ['n', 'salt', 'witness', 'kind'];
  if (raw.kind === 'note') {
    return raw.witness === 'owner' && onlyKeys(raw, base) ? null : 'note_malformed';
  }
  if (raw.kind === 'measure') {
    return raw.witness === 'recorder' && onlyKeys(raw, [...base, 'from_ms', 'to_ms', 'measures', 'tools', 'models'])
      && isTime(raw.from_ms) && isTime(raw.to_ms) && raw.from_ms <= raw.to_ms
      && measuresOk(raw.measures) && labelsOk(raw.tools) && labelsOk(raw.models)
      ? null : 'measure_malformed';
  }
  if (raw.kind !== 'work') return 'line_kind_unknown';
  if (!onlyKeys(raw, [...base, 'action_type', 'count', 'first_at_ms', 'last_at_ms', 'acts_digest', 'detail'])
    || !(RECEIPT_WORK_WITNESSES as readonly unknown[]).includes(raw.witness)
    || !isActionType(raw.action_type)
    || !isWhole(raw.count) || raw.count < 1 || raw.count > RECEIPT_MAX_ACTS_PER_LINE
    || !isTime(raw.first_at_ms) || !isTime(raw.last_at_ms) || raw.first_at_ms > raw.last_at_ms
    || !isStr(raw.acts_digest, HEX64)) return 'work_malformed';
  if (raw.detail !== undefined) {
    const d = raw.detail;
    if (!isRec(d) || Object.keys(d).length === 0 || !onlyKeys(d, ['tools', 'models', 'measures'])
      || !labelsOk(d.tools) || !labelsOk(d.models)
      || (d.measures !== undefined && !measuresOk(d.measures))) return 'work_detail_malformed';
  }
  return null;
}

/** Null when `raw` is a well-formed receipt; otherwise the first thing wrong with it. */
export function receiptShapeError(raw: unknown): string | null {
  if (!isRec(raw) || raw.schema !== RECEIPT_SCHEMA) return 'schema_unknown';
  if (!onlyKeys(raw, ['schema', 'receipt_id', 'issuer', 'issued_at_ms', 'scope', 'lines', 'hidden', 'lines_root', 'private'])) {
    return 'field_unknown';
  }
  if (!isStr(raw.receipt_id, /^rcp_[0-9a-f]{32}$/)) return 'receipt_id_malformed';
  const issuer = raw.issuer;
  if (!isRec(issuer) || !onlyKeys(issuer, ['kind', 'address'])
    || (issuer.kind !== 'person' && issuer.kind !== 'agent') || !isStr(issuer.address, ADDRESS)) return 'issuer_malformed';
  if (!isTime(raw.issued_at_ms)) return 'issued_at_malformed';
  const scope = raw.scope;
  if (!isRec(scope) || !onlyKeys(scope, ['kind', 'project_ref', 'milestone_ref', 'from_ms', 'to_ms'])
    || !isTime(scope.from_ms) || !isTime(scope.to_ms) || scope.from_ms > scope.to_ms
    || !['project', 'range', 'milestone'].includes(scope.kind as string)
    || (scope.project_ref !== undefined && !isStr(scope.project_ref, /^prj_[0-9a-f]{32}$/))
    || (scope.milestone_ref !== undefined && !isStr(scope.milestone_ref, /^mil_[0-9a-f]{32}$/))
    || (scope.kind === 'project' && scope.project_ref === undefined)
    || (scope.kind === 'milestone' && scope.milestone_ref === undefined)) return 'scope_malformed';
  if (!Array.isArray(raw.lines) || !Array.isArray(raw.hidden)
    || raw.lines.length < 1 || raw.lines.length + raw.hidden.length > RECEIPT_MAX_LINES) return 'lines_malformed';
  let last = 0;
  let acts = 0;
  for (const line of raw.lines) {
    const error = lineError(line);
    if (error !== null) return error;
    const l = line as ReceiptLine;
    if (l.n <= last) return 'line_order';
    last = l.n;
    if (l.kind === 'work') {
      acts += l.count;
      if (l.first_at_ms < scope.from_ms || l.last_at_ms > scope.to_ms) return 'line_outside_scope';
    }
    if (l.kind === 'measure' && (l.from_ms < scope.from_ms || l.to_ms > scope.to_ms)) return 'line_outside_scope';
  }
  if (acts > RECEIPT_MAX_ACTS) return 'too_many_acts';
  last = 0;
  for (const h of raw.hidden) {
    if (!isRec(h) || !onlyKeys(h, ['n', 'leaf']) || !isWhole(h.n) || h.n < 1 || !isStr(h.leaf, HEX64)) return 'hidden_malformed';
    if (h.n <= last) return 'hidden_order';
    last = h.n;
  }
  // Numbers run 1..total with none missing: a gap that no commitment explains is refused.
  const numbers = [...(raw.lines as ReceiptLine[]), ...(raw.hidden as { n: number }[])].map((l) => l.n).sort((a, b) => a - b);
  if (numbers.some((n, i) => n !== i + 1)) return 'line_missing';
  if (!receiptSealedOk(raw.private)) return 'private_malformed';
  if (canonicalJson(raw).length > RECEIPT_MAX_CHARS) return 'receipt_too_large';
  if (!isStr(raw.lines_root, HEX64)) return 'lines_root_malformed';
  const receipt = raw as unknown as Receipt;
  if (receiptLinesRootOf(receipt.lines, receipt.hidden) !== receipt.lines_root) return 'lines_root_mismatch';
  return null;
}

// ─── verifying ──────────────────────────────────────────────────────────────────

/** What the pure rules need from outside. Each returns null or false instead of throwing. */
export interface ReceiptCrypto {
  /** The lowercase address that EIP-191-signed `text`, or null. */
  recoverEip191(text: string, signature: string): string | null | Promise<string | null>;
  /** Ed25519 over `signingInput` with the JWK's `x`. */
  verifyEd25519(signingInput: string, signatureB64url: string, jwkX: string): boolean | Promise<boolean>;
  decodeBase64Url(value: string): string;
}

/** Two reads from any Base RPC. Neither touches Provian. */
export interface ReceiptChain {
  ethCall: EthCall;
  getTransactionReceipt(txHash: string): Promise<{
    readonly status?: string;
    readonly from?: string;
    readonly to?: string | null;
    readonly logs?: readonly { readonly address: string; readonly topics: readonly string[]; readonly data: string }[];
  } | null>;
}

export type ReceiptCheckName =
  | 'receipt' | 'owner_signature' | 'provian_statement' | 'acts' | 'answers' | 'burn_on_base' | 'anchors_on_base';

export interface ReceiptCheck {
  readonly check: ReceiptCheckName;
  readonly result: 'pass' | 'fail' | 'waiting' | 'not_run';
  readonly reason?: string;
}

/**
 * verified   — every check passed, the Base reads included.
 * confirming — nothing failed; at least one day of acts is not anchored on Base yet.
 * consistent — nothing failed; the Base reads were not run.
 * A check that could not be run (no answer from the RPC) throws instead of giving a verdict.
 * failed     — at least one check failed. Do not rely on the receipt.
 */
export type ReceiptVerdict = 'verified' | 'confirming' | 'consistent' | 'failed';

export interface ReceiptReport {
  readonly verdict: ReceiptVerdict;
  readonly checks: readonly ReceiptCheck[];
  /** Null when the receipt itself could not be read. */
  readonly hidden_count: number | null;
  readonly answers: readonly ReceiptAnswer[];
}

export interface ReceiptPins {
  /** Provian signing keys the verifier already trusts: `kid` to the JWK's `x`. */
  readonly keys: Readonly<Record<string, string>>;
  readonly minimumBurnAtomic: string;
}

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO_TOPIC = `0x${'0'.repeat(64)}`;

async function readJws(jws: unknown, typ: string, pins: ReceiptPins, crypto: ReceiptCrypto): Promise<Rec | null> {
  if (typeof jws !== 'string') return null;
  const parts = jws.split('.');
  if (parts.length !== 3 || parts.some((p) => !B64URL.test(p))) return null;
  try {
    const header: unknown = JSON.parse(crypto.decodeBase64Url(parts[0]));
    if (!isRec(header) || header.alg !== 'EdDSA' || header.typ !== typ || typeof header.kid !== 'string'
      || !Object.prototype.hasOwnProperty.call(pins.keys, header.kid)) return null;
    if (!(await crypto.verifyEd25519(`${parts[0]}.${parts[1]}`, parts[2], pins.keys[header.kid]))) return null;
    const payload: unknown = JSON.parse(crypto.decodeBase64Url(parts[1]));
    return isRec(payload) && payload.iss === RECEIPT_ISS ? payload : null;
  } catch {
    return null;
  }
}

interface ShownAct { readonly pe_hash: string; readonly action_type: string; readonly timestamp: number }

const batchOk = (b: unknown): b is Rec => isRec(b)
  && onlyKeys(b, ['device_id', 'actor_id', 'seq', 'batch_hash', 'acts_root', 'anchor'])
  && typeof b.device_id === 'string' && b.device_id.length > 0 && b.device_id.length <= 200
  && typeof b.actor_id === 'string' && isWhole(b.seq) && isStr(b.batch_hash, HEX64) && isStr(b.acts_root, HEX64)
  && (b.anchor === undefined || (isRec(b.anchor) && onlyKeys(b.anchor, ['day', 'segment', 'proof', 'merkle_root'])
    && isStr(b.anchor.day, /^\d{4}-\d{2}-\d{2}$/)
    && (b.anchor.segment === undefined || (isWhole(b.anchor.segment) && b.anchor.segment > 0))
    && isStr(b.anchor.merkle_root, ROOT) && Array.isArray(b.anchor.proof) && b.anchor.proof.length <= 64
    && b.anchor.proof.every((p) => isStr(p, /^(0x)?[0-9a-f]{64}$/))));

/** The act an entry shows and its leaf, or null when it is malformed or readable where it must not be. */
function shownActOf(entry: Rec): { shown: ShownAct; leaf: string; redacted: RedactedAct | null } | null {
  if ((entry.act === undefined) === (entry.redacted === undefined)) return null;
  if (entry.redacted !== undefined) {
    const r = entry.redacted;
    if (!isRec(r) || !onlyKeys(r, ['leaf', 'pe_hash', 'action_type', 'timestamp']) || !isStr(r.leaf, HEX64)
      || !isStr(r.pe_hash, HEX64) || !isActionType(r.action_type) || !isTime(r.timestamp)) return null;
    const redacted = r as unknown as RedactedAct;
    return { shown: redacted, leaf: redacted.leaf, redacted };
  }
  const a = entry.act;
  if (!isRec(a) || !onlyKeys(a, ['pe_id', 'pe_hash', 'prev_hash', 'timestamp', 'action_type', 'pricing'])
    || typeof a.pe_id !== 'string' || !isStr(a.pe_hash, HEX64) || typeof a.prev_hash !== 'string'
    || !isTime(a.timestamp) || !isActionType(a.action_type)) return null;
  const act = a as unknown as ActRecord;
  return actPricingIsSealed(act) ? { shown: act, leaf: actLeafOf(act), redacted: null } : null;
}

function actsError(evidence: ReceiptEvidence, statement: Rec): string | null {
  const { acts: entries, batches } = evidence as unknown as { acts: unknown; batches: unknown };
  if (!Array.isArray(entries) || !Array.isArray(batches) || entries.length > RECEIPT_MAX_ACTS
    || batches.length > entries.length || !batches.every(batchOk)) return 'acts_malformed';
  if (batches.some((b) => b.actor_id !== statement.actor_id)) return 'act_of_another_account';
  if (new Set(batches.map((b) => batchLeafOf(b as unknown as ReceiptBatch))).size !== batches.length) return 'batch_repeated';
  const lines = new Map(evidence.receipt.lines.map((l) => [l.n, l]));
  const byLine = new Map<number, ShownAct[]>();
  const seen = new Set<string>();
  const used = new Set<number>();
  const redacted: RedactedAct[] = [];
  for (const entry of entries as unknown[]) {
    if (!isRec(entry) || !onlyKeys(entry, ['n', 'batch', 'act', 'redacted', 'act_proof'])
      || !isWhole(entry.n) || !isWhole(entry.batch) || !Array.isArray(entry.act_proof) || entry.act_proof.length > 64) return 'acts_malformed';
    const batch = batches[entry.batch] as unknown as ReceiptBatch | undefined;
    const read = shownActOf(entry);
    if (batch === undefined || read === null) return 'acts_malformed';
    const line = lines.get(entry.n);
    if (line === undefined || line.kind !== 'work') return 'act_on_wrong_line';
    if (seen.has(read.shown.pe_hash)) return 'act_repeated';
    seen.add(read.shown.pe_hash);
    used.add(entry.batch);
    if (!verifyMerkleProofOf(read.leaf, entry.act_proof as string[], batch.acts_root)) return 'act_not_in_batch';
    const byRelay = batch.device_id.startsWith('relay:');
    if (byRelay !== (line.witness === 'relay' || line.witness === 'chain')) return 'act_witness_mismatch';
    if (line.witness === 'hardware' && (read.redacted !== null
      || (entry.act as ActRecord).pricing.hardware_witness === undefined)) return 'act_witness_mismatch';
    if (read.redacted !== null) redacted.push(read.redacted);
    const own = byLine.get(entry.n);
    if (own === undefined) byLine.set(entry.n, [read.shown]);
    else own.push(read.shown);
  }
  if (used.size !== batches.length) return 'batch_unused';
  if (receiptRedactedDigestOf(redacted) !== (statement.redacted_digest ?? null)) return 'redacted_acts_mismatch';
  for (const line of evidence.receipt.lines) {
    if (line.kind !== 'work') continue;
    const acts = byLine.get(line.n) ?? [];
    if (acts.length !== line.count) return 'act_count_mismatch';
    if (acts.some((a) => a.action_type !== line.action_type)) return 'act_type_mismatch';
    const times = acts.map((a) => a.timestamp);
    if (Math.min(...times) !== line.first_at_ms || Math.max(...times) !== line.last_at_ms) return 'act_time_mismatch';
    if (receiptActsDigestOf(acts.map((a) => a.pe_hash)) !== line.acts_digest) return 'acts_digest_mismatch';
  }
  return null;
}

/** The answer an entry states, or null. */
async function readAnswer(raw: unknown, evidence: ReceiptEvidence, pins: ReceiptPins, crypto: ReceiptCrypto): Promise<ReceiptAnswer | null> {
  if (!isRec(raw) || !onlyKeys(raw, ['statement', 'sealed']) || !receiptSealedOk(raw.sealed)) return null;
  const a = await readJws(raw.statement, RECEIPT_ANSWER_TYP, pins, crypto);
  if (a === null || a.receipt_id !== evidence.receipt.receipt_id || a.digest !== evidence.digest
    || typeof a.answer_id !== 'string' || !['approved', 'milestone_accepted', 'questioned'].includes(a.answer as string)
    || !isStr(a.email_commitment, HEX64) || !isTime(a.answered_at_ms)
    || a.sealed_digest !== receiptSealedDigestOf(raw.sealed as unknown as ReceiptPrivate)
    || (a.lines !== undefined && !(Array.isArray(a.lines) && a.lines.every((n) => evidence.receipt.lines.some((l) => l.n === n))))) return null;
  return a as unknown as ReceiptAnswer;
}

/** `stated`: Provian signed for this burn, so a node that does not know it is behind, not proof of a lie. */
async function burnError(burn: ReceiptBurn, stated: boolean, chain: ReceiptChain): Promise<string | null> {
  const receipt = await chain.getTransactionReceipt(burn.tx_hash);
  if (receipt === null) {
    if (stated) throw new Error('base_rpc_unavailable: this node does not have the burn transaction; use another RPC');
    return 'burn_not_found';
  }
  if (receipt.status !== '0x1') return 'burn_reverted';
  if (receipt.from?.toLowerCase() !== burn.from || receipt.to?.toLowerCase() !== burn.token) return 'burn_not_by_issuer';
  const fromTopic = `0x${burn.from.slice(2).padStart(64, '0')}`;
  const amounts = (receipt.logs ?? [])
    .filter((l) => l.address.toLowerCase() === burn.token && l.topics.length === 3
      && l.topics[0].toLowerCase() === TRANSFER_TOPIC && l.topics[1].toLowerCase() === fromTopic && l.topics[2] === ZERO_TOPIC)
    .map((l) => BigInt(l.data));
  if (!amounts.some((a) => a === BigInt(burn.amount_atomic))) return 'burn_amount_mismatch';
  return null;
}

/** Every batch folds to its stated root, and each day's root is read from Base once. */
async function anchorCheck(batches: readonly ReceiptBatch[], chain: ReceiptChain | null): Promise<ReceiptCheck> {
  const check = 'anchors_on_base' as const;
  const roots = new Map<string, string>();
  let waiting = false;
  for (const batch of batches) {
    const a = batch.anchor;
    if (a === undefined) {
      waiting = true;
      continue;
    }
    if (foldAnchorProof(anchoredLeafOf(batchLeafOf(batch)), a.proof) !== a.merkle_root) return { check, result: 'fail', reason: 'anchor_proof_mismatch' };
    const id = meterAnchorBatchIdOf(a.day, a.segment);
    if ((roots.get(id) ?? a.merkle_root) !== a.merkle_root) return { check, result: 'fail', reason: 'anchor_roots_conflict' };
    roots.set(id, a.merkle_root);
  }
  if (chain === null) return waiting ? { check, result: 'waiting', reason: 'not_anchored_yet' } : { check, result: 'not_run' };
  for (const [id, root] of roots) {
    const onBase = decodeGetBatch(await chain.ethCall(PE_EXPORT_PE_ANCHOR, getBatchCalldata(id)));
    if (onBase === null) throw new Error('base_rpc_unavailable: the anchor read returned no answer');
    // The day may be too new for this node. Waiting is never reported as proof.
    if (!onBase.exists) waiting = true;
    else if (onBase.merkle_root !== root) return { check, result: 'fail', reason: 'anchor_not_on_base' };
  }
  return waiting ? { check, result: 'waiting', reason: 'not_anchored_yet' } : { check, result: 'pass' };
}

const EVIDENCE_KEYS = ['schema', 'spec', 'receipt', 'digest', 'signature', 'burn', 'batches', 'acts', 'statement', 'answers', 'keys'];

/** Null when the parts around the receipt hold only known fields, so nothing unchecked rides along. */
function envelopeError(raw: Rec, pins: ReceiptPins): string | null {
  if (!onlyKeys(raw, EVIDENCE_KEYS) || raw.spec !== RECEIPT_SPEC_URL) return 'evidence_field_unknown';
  if (!Array.isArray(raw.keys) || raw.keys.length < 1 || raw.keys.length > 20
    || !raw.keys.every((k) => isRec(k) && Object.keys(k).length === 4 && k.kty === 'OKP' && k.crv === 'Ed25519'
      && typeof k.kid === 'string' && typeof k.x === 'string')) return 'evidence_keys_malformed';
  // A key the verifier does not already trust is refused by name, never shown as if it had signed.
  return raw.keys.every((k: Rec) => Object.prototype.hasOwnProperty.call(pins.keys, k.kid as string) && pins.keys[k.kid as string] === k.x)
    ? null : 'evidence_key_not_trusted';
}

/**
 * Check an evidence file. With `chain` null the two Base reads are reported `not_run` and the best
 * verdict is `consistent`. A malformed file fails; an RPC that gives no answer throws, so a network
 * fault never reads as a failed receipt.
 */
export async function verifyReceiptEvidence(
  raw: unknown,
  pins: ReceiptPins,
  crypto: ReceiptCrypto,
  chain: ReceiptChain | null,
): Promise<ReceiptReport> {
  const checks: ReceiptCheck[] = [];
  const answers: ReceiptAnswer[] = [];
  const add = (check: ReceiptCheckName, reason: string | null): void => {
    checks.push(reason === null ? { check, result: 'pass' } : { check, result: 'fail', reason });
  };
  const report = (hidden: number | null): ReceiptReport => {
    const has = (r: ReceiptCheck['result']): boolean => checks.some((c) => c.result === r);
    return {
      verdict: has('fail') ? 'failed' : has('not_run') ? 'consistent' : has('waiting') ? 'confirming' : 'verified',
      checks, hidden_count: hidden, answers,
    };
  };
  // A file built to break the reader (deep nesting, wrong types) is malformed, never an exception.
  const pure = <T>(run: () => T, broken: T): T => {
    try {
      return run();
    } catch {
      return broken;
    }
  };

  if (!isRec(raw) || raw.schema !== RECEIPT_EVIDENCE_SCHEMA) {
    add('receipt', 'evidence_schema_unknown');
    return report(null);
  }
  const evidence = raw as unknown as ReceiptEvidence;
  const shape = pure(() => receiptShapeError(raw.receipt) ?? envelopeError(raw, pins)
    ?? (evidence.digest === receiptDigestOf(evidence.receipt) ? null : 'digest_mismatch'), 'receipt_malformed');
  if (shape !== null) {
    add('receipt', shape);
    return report(null);
  }
  add('receipt', null);
  const { receipt, burn, signature } = evidence;
  const issuer = receipt.issuer.address;

  const burnShape = isRec(burn) && onlyKeys(burn, ['chain_id', 'token', 'tx_hash', 'from', 'amount_atomic'])
    && burn.chain_id === PE_EXPORT_BASE_CHAIN_ID && isStr(burn.tx_hash, TX)
    && isStr(burn.amount_atomic, /^[1-9][0-9]{0,40}$/) && isStr(burn.token, ADDRESS);
  const signed = burnShape && isRec(signature) && onlyKeys(signature, ['scheme', 'address', 'value'])
    && signature.scheme === 'eip191_secp256k1' && signature.address === issuer && typeof signature.value === 'string'
    && (await crypto.recoverEip191(receiptSigningText(receipt, burn.tx_hash), signature.value)) === issuer;
  add('owner_signature', signed ? null : 'signature_not_by_issuer');

  const statement = await readJws(evidence.statement, RECEIPT_STATEMENT_TYP, pins, crypto);
  const statementOk = statement !== null && burnShape && statement.receipt_id === receipt.receipt_id
    && statement.digest === evidence.digest && statement.issuer === issuer
    && statement.burn_tx === burn.tx_hash && statement.burn_token === burn.token && statement.burn_atomic === burn.amount_atomic
    && typeof statement.actor_id === 'string' && statement.actor_id.length > 0;
  add('provian_statement', statementOk ? null : 'statement_invalid');
  const actsReason = statementOk ? pure(() => actsError(evidence, statement), 'acts_malformed') : 'statement_invalid';
  add('acts', actsReason);

  let answerError: string | null = null;
  const entries: unknown = evidence.answers;
  if (!Array.isArray(entries) || entries.length > RECEIPT_MAX_ANSWERS) {
    answerError = 'answers_malformed';
  } else {
    for (const entry of entries as unknown[]) {
      const answer = await readAnswer(entry, evidence, pins, crypto);
      if (answer === null) answerError = 'answer_invalid';
      else if (answers.some((a) => a.answer_id === answer.answer_id)) answerError = 'answer_repeated';
      else answers.push(answer);
    }
  }
  add('answers', answerError);

  if (!burnShape || burn.from !== issuer
    || BigInt(burn.amount_atomic) < BigInt(pins.minimumBurnAtomic)) {
    add('burn_on_base', 'burn_malformed');
  } else if (chain === null) {
    checks.push({ check: 'burn_on_base', result: 'not_run' });
  } else {
    add('burn_on_base', await burnError(burn, statementOk, chain));
  }

  if (actsReason !== null) add('anchors_on_base', 'acts_not_proven');
  else checks.push(await anchorCheck(evidence.batches, chain));
  return report(receipt.hidden.length);
}
