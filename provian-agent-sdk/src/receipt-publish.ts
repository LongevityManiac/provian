/**
 * Publish a drafted work receipt, read one back and download its evidence (docs/WORK_RECEIPTS.md).
 *
 * `publishReceipt` spends money, so every step can be repeated: the draft, its link key and the
 * signed burn are on disk before the burn is sent, and running it again takes up the same receipt
 * and the same burn. A second burn is signed only when the first can never land. Everything that can
 * be checked without the relay's private records is checked before the burn, with the published
 * verifier itself.
 */
import { generateKeyPairSync, sign as edSign } from 'crypto';
import { atomicReplacePrivateFile } from './durable-private-file';
import { sendOnce } from './erc8004-validation';
import { guardedFetcher } from './guarded-fetch';
import { DEFAULT_RELAY_URL } from './installed-agent';
import { nodeReceiptCrypto, RECEIPT_MAX_FILE_BYTES, RECEIPT_PINS, verifyReceipt, type ReceiptCheckOptions } from './receipt';
import {
  groupWork, leftOutOf, loadReceipt, openReceiptText, ReceiptBuildError, receiptLink, RECEIPT_PART_MAX_BYTES, saveReceipt, sealDraft,
  type ReceiptLeftOut, type ReceiptState,
} from './receipt-build';
import {
  actPricingIsSealed, receiptAnswerAad, receiptDigestOf, receiptEmailCommitmentOf, receiptPrivateAad, receiptRedactedDigestOf, receiptSigningText, redactAct,
  verifyReceiptEvidence, RECEIPT_EVIDENCE_SCHEMA, RECEIPT_ISS, RECEIPT_SPEC_URL, RECEIPT_STATEMENT_TYP,
  type Receipt, type ReceiptAct, type ReceiptAnswer, type ReceiptAnswerEntry, type ReceiptBatch, type ReceiptReport, type ReceiptWitness,
} from './receipt-wire';

const MAX_PARTS = 120;
/** The relay waits up to 45 seconds for a burn to be mined before it answers. */
const REQUEST_TIMEOUT_MS = 90_000;
/** The relay keeps 2 MB of the evidence file free for the answers that come later. */
const EVIDENCE_MAX_CHARS = RECEIPT_MAX_FILE_BYTES - 2 * 1024 * 1024 - 100_000;
const NO_BURN = `0x${'0'.repeat(64)}`;

/** Something stopped a receipt. `burn` is set once its burn is signed; running it again uses that burn. */
export class ReceiptPublishError extends ReceiptBuildError {
  constructor(message: string, code: string, readonly receiptId: string, readonly burn: ReceiptState['burn'] | null = null) {
    super(message, code);
    this.name = 'ReceiptPublishError';
  }
}

/** The owner has to sign this text themselves: no key for their wallet is here. */
export class ReceiptSignatureNeeded extends ReceiptPublishError {
  constructor(readonly text: string, receiptId: string, burn: ReceiptState['burn'] | null) {
    super('the owner has to sign this receipt with their own wallet', 'SIGNATURE_NEEDED', receiptId, burn);
    this.name = 'ReceiptSignatureNeeded';
  }
}

/** The owner's wallet. The key stays behind these calls. */
export interface ReceiptWallet {
  readonly address: string;
  /** EIP-191 over the text, or null when the owner has to sign it somewhere else. */
  sign(text: string): Promise<string | null>;
  /** Burn from this wallet. The same `name` is the same signed burn, however often it is asked for. */
  burn(request: { readonly name: string; readonly amountAtomic: bigint; readonly beforeSend: (txHash: string) => Promise<void> }): Promise<{ txHash: string; amountAtomic: string }>;
  wasSigned(name: string): Promise<boolean>;
  mined(txHash: string): Promise<'success' | 'reverted'>;
  /** PVT held, ETH held and the ETH one burn may cost, all in the smallest unit. */
  funds(): Promise<{ readonly pvt: bigint; readonly eth: bigint; readonly gas: bigint }>;
}

export interface PublishReceiptOptions {
  readonly wallet: ReceiptWallet;
  readonly relayUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly dir?: string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface PublishedReceipt {
  readonly receipt_id: string;
  readonly status: 'confirming' | 'confirmed';
  /** Holds the key to the names. Give it only to people who may read them. */
  readonly link: string;
  readonly digest: string;
  readonly burn_tx: string;
  readonly burn_atomic: string;
  readonly hidden_count: number;
  /** What the relay could not confirm and how the receipt was corrected, in plain words. */
  readonly changed: readonly string[];
  readonly left_out: readonly ReceiptLeftOut[];
}

// ─── the relay ──────────────────────────────────────────────────────────────────

interface Reply { readonly status: number; readonly body: Record<string, unknown>; readonly retryAfterMs: number | null }

function relay(options: { readonly relayUrl?: string; readonly fetchFn?: typeof fetch }) {
  const base = (options.relayUrl ?? DEFAULT_RELAY_URL).replace(/\/+$/, '');
  const send = options.fetchFn ?? guardedFetcher();
  return async (method: 'GET' | 'POST', path: string, body?: unknown, token?: string): Promise<Reply> => {
    const response = await send(`${base}${path}`, {
      method,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const reply = await response.json().catch(() => null) as Record<string, unknown> | null;
    const after = Number(response.headers.get('retry-after'));
    return { status: response.status, body: reply ?? {}, retryAfterMs: Number.isFinite(after) && after > 0 ? after * 1_000 : null };
  };
}
type Relay = ReturnType<typeof relay>;

/** Ask until the relay gives an answer that waiting can't change. Every receipt request may be repeated. */
async function settled(call: () => Promise<Reply>, sleep: (ms: number) => Promise<void>, attempts = 6): Promise<Reply> {
  for (let i = 1; ; i += 1) {
    let reply: Reply | null = null;
    try {
      reply = await call();
    } catch (error) {
      if (i >= attempts) throw error;
    }
    // A record of this burn already in progress answers 409 until it is finished.
    const wait = reply === null || reply.status === 429 || reply.status >= 500 || reply.body.error === 'burn_not_available';
    if (reply !== null && (!wait || i >= attempts)) return reply;
    await sleep(Math.min(reply?.retryAfterMs ?? 3_000 * i, 60_000));
  }
}

const reasonOf = (reply: Reply): string => (typeof reply.body.error === 'string' ? reply.body.error : `http_${reply.status}`);

// ─── before the burn ────────────────────────────────────────────────────────────

/** The visible acts as they are uploaded, whole. The relay publishes a readable one by its hash only. */
function uploadOf(state: ReceiptState): { n: number; batch: number; act: ReceiptState['acts'][number]['act']; act_proof: readonly string[] }[] {
  return state.lines.flatMap((l, i) => (l.kind === 'work' && !l.hidden
    ? l.acts.map((at) => ({ n: i + 1, batch: state.acts[at].batch, act: state.acts[at].act, act_proof: state.acts[at].act_proof })) : []));
}

interface Part { readonly batches: ReceiptBatch[]; readonly acts: { n: number; batch: number; act: unknown; act_proof: readonly string[] }[] }

export function receiptParts(state: ReceiptState): Part[] {
  const parts: Part[] = [];
  let part: Part | null = null;
  let size = 0;
  let at = new Map<number, number>();
  for (const entry of uploadOf(state)) {
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
    const batchBytes = Buffer.byteLength(JSON.stringify(state.batches[entry.batch])) + 1;
    if (part === null || size + bytes + (at.has(entry.batch) ? 0 : batchBytes) > RECEIPT_PART_MAX_BYTES) {
      part = { batches: [], acts: [] };
      parts.push(part);
      size = 60;
      at = new Map();
    }
    let index = at.get(entry.batch);
    if (index === undefined) {
      index = part.batches.push(state.batches[entry.batch]) - 1;
      at.set(entry.batch, index);
      size += batchBytes;
    }
    part.acts.push({ ...entry, batch: index });
    size += bytes;
  }
  return parts;
}

/**
 * Run the published verifier over the evidence as the relay will write it, under a throwaway key in
 * place of Provian's. What it can't cover is the owner's signature, which needs the burn, and what
 * only the relay's own records say.
 */
async function rehearse(state: ReceiptState): Promise<void> {
  const uploaded = uploadOf(state);
  const used = [...new Set(uploaded.map((a) => a.batch))];
  const acts = uploaded.map(({ n, batch, act, act_proof }): ReceiptAct => ({
    n, batch: used.indexOf(batch), act_proof, ...(actPricingIsSealed(act) ? { act } : { redacted: redactAct(act) }),
  }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { x } = publicKey.export({ format: 'jwk' }) as { x: string };
  const digest = receiptDigestOf(state.receipt);
  const { address } = state.issuer;
  const amount = RECEIPT_PINS.minimumBurnAtomic;
  const encode = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  const signing = `${encode({ alg: 'EdDSA', typ: RECEIPT_STATEMENT_TYP, kid: 'rehearsal' })}.${encode({
    iss: RECEIPT_ISS, receipt_id: state.receipt_id, digest, issuer: address, burn_tx: NO_BURN, burn_token: address, burn_atomic: amount,
    published_at_ms: state.created_at_ms, actor_id: state.actor_id, redacted_digest: receiptRedactedDigestOf(acts.flatMap((a) => (a.redacted ? [a.redacted] : []))),
  })}`;
  const evidence = {
    schema: RECEIPT_EVIDENCE_SCHEMA, spec: RECEIPT_SPEC_URL, receipt: state.receipt, digest,
    signature: { scheme: 'eip191_secp256k1', address, value: '' }, burn: { chain_id: 8453, token: address, tx_hash: NO_BURN, from: address, amount_atomic: amount },
    batches: used.map((i) => state.batches[i]), acts, statement: `${signing}.${edSign(null, Buffer.from(signing), privateKey).toString('base64url')}`,
    answers: [], keys: [{ kty: 'OKP', crv: 'Ed25519', x, kid: 'rehearsal' }],
  };
  const report = await verifyReceiptEvidence(evidence, { keys: { rehearsal: x }, minimumBurnAtomic: amount }, nodeReceiptCrypto, null);
  const failed = report.checks.find((c) => c.result === 'fail' && c.check !== 'owner_signature');
  if (failed !== undefined) throw new ReceiptPublishError(`this receipt would not pass its own check (${failed.reason ?? failed.check}); nothing was burned`, 'WOULD_NOT_VERIFY', state.receipt_id);
  if (JSON.stringify(evidence).length > EVIDENCE_MAX_CHARS || receiptParts(state).length > MAX_PARTS) {
    throw new ReceiptPublishError('this receipt is too large to publish; choose a shorter period. Nothing was burned', 'TOO_LARGE', state.receipt_id);
  }
}

const pvt = (atomic: bigint): string => {
  const [units, rest] = [atomic / 10n ** 18n, (atomic % 10n ** 18n).toString().padStart(18, '0').slice(0, 4).replace(/0+$/, '')];
  return `${units}${rest ? `.${rest}` : ''}`;
};

/** How to get a little ETH onto the wallet that pays the gas. */
export function addEthSteps(address: string): string[] {
  return [
    'Open the wallet or exchange where you buy or hold ETH and choose to send or withdraw ETH.',
    `Send it to this address: ${address}`,
    'Choose the network called Base. ETH sent on another network does not arrive here.',
    'A small amount is enough: 0.0005 ETH covers many receipts.',
    'When it arrives, usually within a minute, run the same command again.',
  ];
}

export class ReceiptNeedsEth extends ReceiptPublishError {
  readonly steps: readonly string[];
  constructor(address: string, receiptId: string) {
    super(`this wallet has no ETH on Base to pay for the transaction. Nothing was burned`, 'NEEDS_ETH', receiptId);
    this.name = 'ReceiptNeedsEth';
    this.steps = addEthSteps(address);
  }
}

// ─── publishing ─────────────────────────────────────────────────────────────────

/**
 * Publish this draft: check it, burn once, sign, upload and publish. Safe to run again after any
 * failure. When the relay can't confirm who saw an act, the receipt is corrected and signed again
 * for the same burn, and `changed` says how.
 */
export async function publishReceipt(receiptId: string, options: PublishReceiptOptions): Promise<PublishedReceipt> {
  const { wallet, dir } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
  const ask = relay(options);
  const loaded = loadReceipt(receiptId, dir);
  if (loaded === null) throw new ReceiptPublishError(`there is no draft ${receiptId} on this machine`, 'DRAFT_NOT_FOUND', receiptId);
  let state = loaded;
  const keep = (next: ReceiptState): void => {
    saveReceipt(next, dir);
    state = next;
  };
  const stop = (message: string, code: string): ReceiptPublishError => new ReceiptPublishError(
    state.burn === undefined ? `${message}. Nothing was burned` : `${message}. The burn ${state.burn.tx_hash} is kept: publish ${receiptId} again and it is used, with no second burn`, code, receiptId, state.burn ?? null);
  const changed: string[] = [];
  const finish = (status: unknown): PublishedReceipt => {
    if (state.published_at_ms === undefined) keep({ ...state, published_at_ms: (options.now ?? Date.now)() });
    return {
      receipt_id: receiptId, status: status === 'confirmed' ? 'confirmed' : 'confirming', link: receiptLink(state), digest: receiptDigestOf(state.receipt),
      burn_tx: state.burn?.tx_hash ?? '', burn_atomic: state.burn?.amount_atomic ?? '', hidden_count: state.receipt.hidden.length, changed, left_out: state.left_out,
    };
  };
  if (state.closed !== undefined) throw new ReceiptPublishError(`${receiptId} can't be published (${state.closed}). Draft it again`, 'DRAFT_CLOSED', receiptId, state.burn ?? null);
  if (wallet.address.toLowerCase() !== state.issuer.address) throw stop(`this draft is for ${state.issuer.address}, not ${wallet.address}`, 'WRONG_WALLET');

  // An earlier run may have finished without hearing so. This also shows the relay is there before any burn.
  let there: Reply;
  try {
    there = await settled(() => ask('GET', `/v1/receipts/${receiptId}`), sleep, state.burn === undefined ? 2 : 6);
  } catch (error) {
    throw stop(`Provian could not be reached (${(error as Error).message})`, 'RELAY_UNREACHABLE');
  }
  if (there.status === 200) {
    if (there.body.digest !== receiptDigestOf(state.receipt)) throw stop('Provian has published a different receipt under this id', 'RECEIPT_ID_TAKEN');
    return finish(there.body.status);
  }
  if (there.body.error !== 'receipt_not_found') throw stop(`Provian is not taking receipts right now (${reasonOf(there)})`, 'RELAY_UNREACHABLE');

  if (state.burn === undefined || state.burn.name !== null) {
    let amountAtomic = BigInt(state.burn?.amount_atomic ?? RECEIPT_PINS.minimumBurnAtomic);
    // Once a burn is signed its PVT may be gone already, so only a first burn is checked for funds.
    if (state.burn === undefined) {
      await rehearse(state);
      amountAtomic = await floorAtomic(ask, sleep).catch((error: unknown) => { throw stop(`the fee could not be read (${(error as Error).message})`, 'RELAY_UNREACHABLE'); });
      const funds = await wallet.funds().catch((error: unknown) => { throw stop(`the wallet's balance on Base could not be read (${(error as Error).message})`, 'BASE_UNREACHABLE'); });
      if (funds.pvt < amountAtomic) throw stop(`publishing burns ${pvt(amountAtomic)} PVT and this wallet holds ${pvt(funds.pvt)}`, 'NOT_ENOUGH_PVT');
      if (funds.eth < funds.gas) throw new ReceiptNeedsEth(wallet.address, receiptId);
    }
    try {
      await sendOnce(burnName(receiptId), (name) => wallet.wasSigned(name), async (name) => {
        const sent = await wallet.burn({
          name, amountAtomic,
          beforeSend: async (txHash) => keep({ ...state, burn: { name, tx_hash: txHash.toLowerCase(), amount_atomic: amountAtomic.toString() } }),
        });
        keep({ ...state, burn: { name, tx_hash: sent.txHash.toLowerCase(), amount_atomic: sent.amountAtomic } });
        if (await wallet.mined(sent.txHash) !== 'success') throw new ReceiptPublishError(`the burn ${sent.txHash} reverted on Base, so nothing was burned`, 'REQUEST_REVERTED', receiptId);
      });
    } catch (error) {
      if (error instanceof ReceiptPublishError) throw error;
      throw stop(`the burn did not finish (${(error as Error).message})`, 'BURN_NOT_FINISHED');
    }
  }

  const { burn } = state;
  if (burn === undefined) throw stop('no burn was made', 'BURN_NOT_FINISHED');
  let restarts = 0;
  for (;;) {
    const text = receiptSigningText(state.receipt, burn.tx_hash);
    const signature = await wallet.sign(text);
    if (signature === null) throw new ReceiptSignatureNeeded(text, receiptId, burn);
    const reply = await attempt(ask, state, signature, sleep).catch((error: unknown) => { throw stop(`Provian could not be reached (${(error as Error).message})`, 'RELAY_UNREACHABLE'); });
    if (reply.status === 200) return finish(reply.body.status);
    const reason = reasonOf(reply);
    const refused = Array.isArray(reply.body.acts) ? reply.body.acts.filter((a): a is string => typeof a === 'string') : [];
    if (refused.length > 0 && (reason === 'act_witness_not_confirmed' || reason === 'hardware_report_not_confirmed')) {
      let corrected: { state: ReceiptState; changes: string[] };
      try {
        corrected = correct(state, reason, new Set(refused));
      } catch (error) {
        throw stop(`Provian could not confirm who saw these acts, and nothing is left to show (${(error as Error).message}). To use the burn for another receipt, add --burn-tx ${burn.tx_hash} --burn-amount-atomic ${burn.amount_atomic}`, 'NOTHING_LEFT');
      }
      if (corrected.changes.length === 0) throw stop(`Provian refused acts this draft does not hold (${reason})`, reason.toUpperCase());
      changed.push(...corrected.changes);
      keep(corrected.state);
      continue;
    }
    // Another run took over the upload, or a draft expired in between: start the upload again.
    if ((reason === 'upload_token_invalid' || reason === 'part_missing' || reason === 'receipt_changed' || reason === 'draft_expired') && restarts < 2) {
      restarts += 1;
      continue;
    }
    if (DEAD_BURN.has(reason)) {
      keep({ ...state, closed: reason });
      throw new ReceiptPublishError(`the burn ${burn.tx_hash} can't publish this receipt (${reason === 'burn_revoked' ? 'it did not become final on Base' : 'it was used already'}). Draft the receipt again to publish it with a new burn`, reason.toUpperCase(), receiptId, burn);
    }
    if (reply.status === 429 || reply.status >= 500) throw stop(`Provian can't finish this receipt right now (${reason})`, reason.toUpperCase());
    throw stop(`Provian refused this receipt: ${reason}`, reason.toUpperCase());
  }
}

const burnName = (receiptId: string): string => `receipt-burn-${receiptId}`;
/** This burn can never publish this receipt, so running it again must not use it. */
const DEAD_BURN = new Set(['burn_already_used', 'burn_revoked']);

/** What one receipt burns: the Provenance Envelope fact fee, never below what the verifier requires. */
async function floorAtomic(ask: Relay, sleep: (ms: number) => Promise<void>): Promise<bigint> {
  const reply = await settled(() => ask('GET', '/v1/present/floor?tier=pe_fact'), sleep, 3);
  const raw = (reply.body.floors as { pe_fact?: { floor_atomic?: unknown } } | undefined)?.pe_fact?.floor_atomic;
  if (reply.status !== 200 || typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) throw new Error(reasonOf(reply));
  const least = BigInt(RECEIPT_PINS.minimumBurnAtomic);
  return BigInt(raw) > least ? BigInt(raw) : least;
}

/** Start, upload and publish once. Returns the reply that ended it. */
async function attempt(ask: Relay, state: ReceiptState, signature: string, sleep: (ms: number) => Promise<void>): Promise<Reply> {
  const { receipt_id: id, receipt, burn } = state;
  const started = await settled(() => ask('POST', '/v1/receipts', { receipt, signature, burn_tx_hash: burn?.tx_hash, burn_atomic: burn?.amount_atomic }), sleep);
  // No token means it is published already.
  if (started.status !== 200 || typeof started.body.upload_token !== 'string') return started;
  const token = started.body.upload_token;
  const parts = receiptParts(state);
  for (let part = 0; part < parts.length; part += 1) {
    const sent = await settled(() => ask('POST', `/v1/receipts/${id}/acts`, { part, ...parts[part] }, token), sleep);
    if (sent.status !== 200) return sent;
  }
  return settled(() => ask('POST', `/v1/receipts/${id}/publish`, { parts: parts.length }, token), sleep);
}

/** Move or drop the acts the relay named: a chain act it can't place becomes a relay act, a relay act nobody checked is left out, a report that won't verify leaves its act seen by the device. */
function correct(state: ReceiptState, reason: 'act_witness_not_confirmed' | 'hardware_report_not_confirmed', refused: ReadonlySet<string>): { state: ReceiptState; changes: string[] } {
  const entries: { at: number; witness: ReceiptWitness }[] = [];
  const dropped: string[] = [];
  let toRelay = 0;
  let toDevice = 0;
  for (const line of state.lines) {
    if (line.kind !== 'work' || line.hidden) continue;
    for (const at of line.acts) {
      const { act } = state.acts[at];
      const named = refused.has(act.pe_hash) && (reason === 'hardware_report_not_confirmed') === (line.witness === 'hardware');
      if (!named) entries.push({ at, witness: line.witness });
      else if (line.witness === 'hardware') {
        entries.push({ at, witness: 'device' });
        toDevice += 1;
      } else if (line.witness === 'chain') {
        entries.push({ at, witness: 'relay' });
        toRelay += 1;
      } else dropped.push(act.pe_id);
    }
  }
  const acts = (n: number): string => (n === 1 ? '1 act' : `${n} acts`);
  const changes = [
    ...(toRelay > 0 ? [`${acts(toRelay)} moved from "read from a public blockchain" to "checked by Provian with someone else"`] : []),
    ...(toDevice > 0 ? [`${acts(toDevice)} moved to "seen by the recording machine": the hardware report could not be checked again`] : []),
    ...(dropped.length > 0 ? [`${acts(dropped.length)} left out: Provian recorded ${dropped.length === 1 ? 'it' : 'them'} without checking with anyone else`] : []),
  ];
  if (changes.length === 0) return { state, changes };
  const kept = state.lines.filter((l) => l.kind !== 'work' || l.hidden);
  return {
    changes,
    state: sealDraft({
      ...state, lines: [...groupWork(state.acts, entries), ...kept],
      left_out: dropped.length > 0 ? [...state.left_out, leftOutOf('relay_did_not_confirm', dropped)] : state.left_out,
    }),
  };
}

// ─── reading ────────────────────────────────────────────────────────────────────

/** A receipt's id and, from a whole link, the key to its names. */
export function parseReceiptRef(value: string): { readonly id: string; readonly key: string | null } {
  const id = /rcp_[0-9a-f]{32}(?![0-9a-f])/.exec(value)?.[0];
  if (id === undefined) throw new ReceiptBuildError('that is not a receipt id or a receipt link', 'RECEIPT_ID_MALFORMED');
  return { id, key: /#k=([A-Za-z0-9_-]{43})$/.exec(value.trim())?.[1] ?? null };
}

export interface ReceiptReadOptions {
  readonly relayUrl?: string;
  readonly fetchFn?: typeof fetch;
  /** Where this machine keeps its drafts, to find the key of a receipt made here. */
  readonly dir?: string;
}

export interface PublishedReceiptView {
  readonly receipt_id: string;
  readonly status: 'confirming' | 'confirmed';
  readonly digest: string;
  readonly published_at_ms: number;
  readonly receipt: Receipt;
  readonly answers: readonly ReceiptAnswerEntry[];
  readonly evidence_url: string;
  /** The names and notes, when the link's key is known. */
  readonly private_text: Record<string, unknown> | null;
  /** Each answer in the client's words, when the link's key is known. `email` is there only when it matches what the relay signed. */
  readonly answer_texts: readonly ({ readonly email?: string; readonly text?: string } | null)[];
}

/** Read a published receipt by its id or its link. */
export async function getReceipt(ref: string, options: ReceiptReadOptions = {}): Promise<PublishedReceiptView> {
  const { id, key: given } = parseReceiptRef(ref);
  const reply = await relay(options)('GET', `/v1/receipts/${id}`);
  if (reply.status !== 200) throw new ReceiptBuildError(reply.status === 404 ? 'Provian has published no receipt with this id' : `the receipt could not be read (${reasonOf(reply)})`, 'RECEIPT_NOT_READ');
  const view = reply.body as unknown as Omit<PublishedReceiptView, 'private_text' | 'answer_texts'>;
  const key = given ?? loadReceipt(id, options.dir)?.link_key ?? null;
  return {
    ...view,
    private_text: key === null ? null : openReceiptText(key, receiptPrivateAad(id), view.receipt.private),
    answer_texts: view.answers.map((a) => (key === null ? null : answerText(a, openReceiptText(key, receiptAnswerAad(id), a.sealed)))),
  };
}

/** What an answer's statement says. The evidence file is where its signature is checked. */
export function readAnswerStatement(statement: string): Partial<ReceiptAnswer> {
  try {
    return JSON.parse(Buffer.from(statement.split('.')[1], 'base64url').toString('utf8')) as Partial<ReceiptAnswer>;
  } catch {
    return {};
  }
}

/** The relay can't read the sealed words, so an address the sender merely claims is never shown as theirs. */
function answerText(answer: ReceiptAnswerEntry, opened: Record<string, unknown> | null): PublishedReceiptView['answer_texts'][number] {
  if (opened === null) return null;
  const { email, email_salt: salt, text } = opened;
  const confirmed = typeof email === 'string' && typeof salt === 'string'
    && receiptEmailCommitmentOf(email, salt) === readAnswerStatement(answer.statement).email_commitment;
  return { ...(confirmed ? { email } : {}), ...(typeof text === 'string' ? { text } : {}) };
}

/** Download a receipt's evidence file and check it with the published verifier. */
export async function downloadEvidence(ref: string, file: string, options: ReceiptReadOptions & ReceiptCheckOptions = {}): Promise<ReceiptReport & { readonly file: string; readonly bytes: number }> {
  const { id } = parseReceiptRef(ref);
  const response = await (options.fetchFn ?? guardedFetcher())(`${(options.relayUrl ?? DEFAULT_RELAY_URL).replace(/\/+$/, '')}/v1/receipts/${id}/evidence`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new ReceiptBuildError(response.status === 404 ? 'Provian has published no receipt with this id' : `the evidence could not be downloaded (http_${response.status})`, 'RECEIPT_NOT_READ');
  const evidence = JSON.parse(text) as { receipt?: { receipt_id?: unknown } };
  if (evidence.receipt?.receipt_id !== id) throw new ReceiptBuildError('the relay sent the evidence of another receipt', 'EVIDENCE_MISMATCH');
  atomicReplacePrivateFile(file, text);
  const report = await verifyReceipt(evidence, options).catch((error: unknown) => {
    throw new ReceiptBuildError(`the evidence is saved in ${file}, but Base could not be read, so there is no verdict (${(error as Error).message}). Try another --rpc-url`, 'CHECK_NOT_RUN');
  });
  return { file, bytes: Buffer.byteLength(text), ...report };
}
