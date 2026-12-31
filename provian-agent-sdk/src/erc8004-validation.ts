/**
 * Provian as an ERC-8004 validator, from the agent's side.
 *
 * An agent with an ERC-8004 ID names Provian as its validator on Base and asks one yes-or-no
 * question about its own record. It burns PVT for an ordinary reputation presentation; Provian
 * posts 100 (the record meets the question) or 0 (it does not) to the Validation Registry.
 *
 * `runValidationRequest` is the whole act: the registry request (the agent's gas), the burn and
 * presentation (the existing `respondToChallenge`), and the wait for the answer. It is safe to run
 * again after any failure: the relay resumes the same unanswered request instead of a second one,
 * and the signer's journal returns the transaction it already signed for a step instead of another.
 * `verifyValidationAnswer` is the other side: anyone checks a published answer, free, with no account.
 */
import { createPublicKey, verify as verifySignature } from 'crypto';
import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem';
import type { ChallengeEnvelope } from './challenge';
import type { PredicateRequest } from './presentation';
import { ProvianError } from './errors';
import { keccak256 } from './keccak256';
import { guardedFetcher } from './guarded-fetch';
import { sendTransaction } from './evm-signer';
import { ERC8004_VALIDATION_REGISTRY } from './evm-allowlist';
import { waitForReceipt } from './evm-bond';
import { deriveAddressFromPrivateKey } from './wallet';

export const PROVIAN_VALIDATIONS_URL = 'https://api.provian.ai/v1/validations';
/** The one address Provian answers from. The registry lets no other address write an answer under it. */
export const PROVIAN_VALIDATOR_ADDRESS = '0xb106cC87dbDCD64EA88A410D804ceAeC6d0A0358';
const PROVIAN_JWKS_URL = 'https://api.provian.ai/v1/present/jwks';
const DEFAULT_BASE_RPC_URL = 'https://mainnet.base.org';
const ANSWER_TYP = 'provian-erc8004-answer+jwt';
const HASH_RE = /^0x[0-9a-f]{64}$/;
const VALIDATION_ABI = parseAbi([
  'function validationRequest(address validatorAddress, uint256 agentId, string requestURI, bytes32 requestHash)',
  'function getValidationStatus(bytes32 requestHash) view returns (address validatorAddress, uint256 agentId, uint8 response, bytes32 responseHash, string tag, uint256 lastUpdate)',
]);

const hashOf = (json: string): string => `0x${keccak256(Buffer.from(json, 'utf8')).toString('hex')}`;

/** The one predicate a question carries, compared field by field. */
function sameQuestion(a: Record<string, unknown>, b: PredicateRequest): boolean {
  const set = (v: unknown): string => JSON.stringify([...new Set(Array.isArray(v) ? v as number[] : [])].sort((x, y) => x - y));
  return a.field === b.field && a.op === b.op && (b.op === 'in' ? set(a.set) === set(b.set) : a.threshold === b.threshold);
}

export type ValidationRequestCall = { readonly chain_id: number; readonly from: string; readonly to: string; readonly value: string; readonly data: string };

export class ValidationRequestError extends ProvianError {
  /** The request this run was working on, when it got that far. Running the same command again resumes it. */
  readonly requestHash?: string;
  /** For `REQUEST_FROM_ID_OWNER`: the registry call the ID's owning wallet sends itself. */
  readonly call?: ValidationRequestCall;
  constructor(message: string, code: string, details: { requestHash?: string; call?: ValidationRequestCall } = {}) {
    super(message, code);
    this.name = 'ValidationRequestError';
    if (details.requestHash) this.requestHash = details.requestHash;
    if (details.call) this.call = details.call;
  }
}

export interface AskValidatorOptions {
  /** The agent's ERC-8004 ID on Base. It must belong to this agent's Provian wallet or one it has linked. */
  readonly agentId: string | number | bigint;
  /** One question, e.g. `{ field: 'work.witnessed', op: 'gte', threshold: 10000 }`. */
  readonly question: PredicateRequest;
  readonly privateKeyHex: string;
  readonly rpcUrl: string;
  /** Called before anything is sent or burned. Return false to stop there. */
  readonly onQuote?: (quote: { question: string; currentAnswer: boolean | null; burnAmountAtomic: string }) => Promise<boolean> | boolean;
  /** A burn already broadcast for this request (from a BurnNotPresentedError): present it instead of burning again. */
  readonly burnTx?: { txHash: string; amountAtomic: string | bigint };
  readonly burnAmountAtomic?: string | bigint;
  /** How long to wait for the answer to reach Base (default 3 minutes). It is posted either way. */
  readonly waitMs?: number;
}

export interface ValidationResult {
  readonly requestHash: string;
  readonly status: 'answered' | 'presented';
  readonly question: string;
  /** Present once answered. */
  readonly met?: boolean;
  readonly response?: number;
  readonly requestTx: string | null;
  readonly responseTx: string | null;
  readonly page: string;
  readonly burnTx?: string;
  readonly burnAmountAtomic?: string;
}

export interface ValidationRequestDeps {
  readonly walletId: string;
  request(path: string, init: { method: 'GET' | 'POST'; body?: unknown }): Promise<Record<string, unknown>>;
  floorAtomic(): Promise<bigint>;
  /** Has this machine's signer already signed the transaction under this name? */
  wasSigned(operationId: string): Promise<boolean>;
  /** Burn and present. The same `burnOperationId` is the same burn, however often it is asked for. */
  respond(challenge: ChallengeEnvelope, burnOperationId: string): Promise<{ token: string; txHash: string; burnAmountAtomic: string }>;
  readonly send?: typeof sendTransaction;
  readonly waitForReceipt?: typeof waitForReceipt;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** Retry only what the relay says can clear by itself: not on Base yet, unavailable, or no answer at all. */
function transient(error: unknown): boolean {
  const status = (error as { httpStatus?: unknown } | null)?.httpStatus;
  return status === null || status === 425 || status === 429 || (typeof status === 'number' && status >= 500);
}

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

/** This exact transaction can never have an effect: another took its nonce, Base ran it and it reverted, or it was never signed. */
function neverHappened(error: unknown): boolean {
  if (codeOf(error) === 'NONCE_CONFLICT' || codeOf(error) === 'OPERATION_MISMATCH' || codeOf(error) === 'REQUEST_REVERTED') return true;
  const cause = (error as { cause?: { httpStatus?: unknown; relayCode?: unknown } } | null)?.cause;
  return codeOf(error) === 'BURN_NOT_PRESENTED' && cause?.httpStatus === 400 && cause.relayCode === 'tx_failed';
}

const STEP_NAMES = 5;

/**
 * One step's transaction. It is signed again, under the next name, only when the last one never
 * happened. One already signed under any of the names comes first: a name that was only reserved
 * must never be signed beside it.
 */
async function sendOnce<T>(name: string, wasSigned: (operationId: string) => Promise<boolean>, send: (operationId: string) => Promise<T>): Promise<T> {
  let i = 0;
  for (let n = 0; n < STEP_NAMES; n++) if (await wasSigned(`${name}-${n}`)) { i = n; break; }
  for (; ; i++) {
    try { return await send(`${name}-${i}`).catch((error: unknown) => {
      // Another run may have signed this step meanwhile. Asking once more finds what it signed.
      if (codeOf(error) !== 'OPERATION_MISMATCH') throw error;
      return send(`${name}-${i}`);
    }); } catch (error) {
      if (i >= STEP_NAMES - 1 || !neverHappened(error)) throw error;
    }
  }
}

export async function runValidationRequest(deps: ValidationRequestDeps, opts: AskValidatorOptions): Promise<ValidationResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const persist = async <T>(attempts: number, run: () => Promise<T>): Promise<T> => {
    for (let i = 1; ; i++) {
      try { return await run(); } catch (error) {
        if (i >= attempts || !transient(error)) throw error;
        await sleep(3_000);
      }
    }
  };
  const agentId = String(opts.agentId);
  const base = `/v1/agent/wallet/${encodeURIComponent(deps.walletId)}/validations`;
  const open = (attempts: number, burnTx?: string) => persist(attempts, () => deps.request(base, { method: 'POST',
    body: { erc8004_agent_id: agentId, question: opts.question, ...(burnTx ? { burn_tx_hash: burnTx } : {}) } }));
  const opened = await open(3, opts.burnTx?.txHash);

  // The relay wrote the document; this agent commits to it only after checking that it asks exactly this.
  const requestHash = String(opened.request_hash);
  const json = String(opened.request_json);
  let document: { validator?: unknown; agent_id?: unknown; validation_registry?: unknown; question?: Record<string, unknown> };
  try { document = JSON.parse(json) as typeof document; } catch { document = {}; }
  if (!HASH_RE.test(requestHash) || hashOf(json) !== requestHash || document.agent_id !== agentId
    || document.validation_registry !== `eip155:8453:${ERC8004_VALIDATION_REGISTRY}`
    || typeof document.validator !== 'string' || !document.question || !sameQuestion(document.question, opts.question)) {
    throw new ValidationRequestError('the relay returned a request that does not match this question; nothing was sent or burned', 'REQUEST_MISMATCH');
  }
  const question = String(opened.question);
  const page = `https://provian.ai/validations/?id=${requestHash}`;
  let burn: { txHash: string; burnAmountAtomic: string } | undefined;

  if (opened.status === 'open') {
    const burnAmount = opts.burnTx?.amountAtomic ?? opts.burnAmountAtomic ?? await deps.floorAtomic();
    const currentAnswer = typeof opened.current_answer === 'boolean' ? opened.current_answer : null;
    if (opts.onQuote && !await opts.onQuote({ question, currentAnswer, burnAmountAtomic: String(burnAmount) })) {
      throw new ValidationRequestError('stopped before anything was sent or burned', 'DECLINED', { requestHash });
    }
    if (opened.call) {
      const address = deriveAddressFromPrivateKey(opts.privateKeyHex);
      const owner = String(opened.agent_id_owner);
      const data = encodeFunctionData({ abi: VALIDATION_ABI, functionName: 'validationRequest',
        args: [document.validator as Hex, BigInt(agentId), `${PROVIAN_VALIDATIONS_URL}/${requestHash}/request`, requestHash as Hex] });
      if (owner.toLowerCase() !== address.toLowerCase()) {
        throw new ValidationRequestError(
          `ERC-8004 ID ${agentId} belongs to your linked wallet ${owner}, so that wallet sends the registry request. Send \`call\` from it on Base, then run this again. Nothing was sent or burned.`,
          'REQUEST_FROM_ID_OWNER', { requestHash, call: { chain_id: 8453, from: owner, to: ERC8004_VALIDATION_REGISTRY, value: '0', data } });
      }
      await sendOnce(`erc8004-request-${requestHash}`, deps.wasSigned, async (operationId) => {
        const sent = await (deps.send ?? sendTransaction)({ privateKeyHex: opts.privateKeyHex, address }, {
          to: ERC8004_VALIDATION_REGISTRY, data, chain: 'base', rpcUrl: opts.rpcUrl, operationId,
        });
        if (await (deps.waitForReceipt ?? waitForReceipt)({ chain: 'base', hash: sent.hash as Hex, rpcUrl: opts.rpcUrl }) !== 'success') {
          throw new ValidationRequestError(`the registry request ${sent.hash} reverted on Base; nothing was burned`, 'REQUEST_REVERTED', { requestHash });
        }
      });
    }
    // The relay signs a challenge only once it sees this request on Base and can pay for the answer.
    const challenge = await persist(20, () => deps.request(`${base}/${requestHash}/challenge`, { method: 'POST' })) as unknown as ChallengeEnvelope;
    if (challenge.audience !== 'provian.ai' || !String(challenge.challenge).startsWith(`erc8004-validation:${requestHash}:`)
      || challenge.predicates?.length !== 1 || !sameQuestion(challenge.predicates[0] as unknown as Record<string, unknown>, opts.question)) {
      throw new ValidationRequestError('the relay returned a challenge that does not match this request; nothing was burned', 'CHALLENGE_MISMATCH', { requestHash });
    }
    // The relay takes a presentation as it issues it. When a reply is lost, or an earlier run already
    // presented this burn, it says so here, and the burn is not needed twice.
    const alreadyTaken = async (txHash: string): Promise<boolean> => {
      const again = await open(5, txHash).catch(() => null);
      return again?.request_hash === requestHash && again.status !== 'open';
    };
    let presented: Awaited<ReturnType<ValidationRequestDeps['respond']>> | undefined;
    try {
      presented = await sendOnce(`erc8004-burn-${requestHash}-${Number(opened.attempt ?? 0)}`, deps.wasSigned, (operationId) => deps.respond(challenge, operationId));
      burn = presented;
    } catch (error) {
      const sent = error as { txHash?: string; amountAtomic?: string };
      if (codeOf(error) !== 'BURN_NOT_PRESENTED' || !sent.txHash || !await alreadyTaken(sent.txHash)) throw error;
      burn = { txHash: sent.txHash, burnAmountAtomic: String(sent.amountAtomic) };
    }
    if (presented) {
      const { token, txHash } = presented;
      try {
        await persist(10, () => deps.request(`${base}/${requestHash}/presentation`, { method: 'POST', body: { token } }));
      } catch (error) {
        if (!await alreadyTaken(txHash)) {
          throw new ValidationRequestError(
            `burn ${txHash} was presented, but Provian has not taken the presentation for this request (${error instanceof Error ? error.message : 'unknown'}). Run this again: it uses the same burn and sends no other.`,
            'PRESENTATION_NOT_ACCEPTED', { requestHash });
        }
      }
    }
  }

  const deadline = now() + (opts.waitMs ?? 180_000);
  const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  for (;;) {
    let state: Record<string, unknown>;
    try { state = await persist(5, () => deps.request(`${base}/${requestHash}`, { method: 'GET' })); } catch (error) {
      // The presentation is in. Not being able to read its progress is not a failure to ask.
      if (!transient(error)) throw error;
      state = { status: 'presented' };
      if (now() < deadline) { await sleep(4_000); continue; }
    }
    if (state.status === 'refused') throw new ValidationRequestError(`Provian did not answer this request: ${String(state.reason)}`, 'VALIDATION_REFUSED', { requestHash });
    if (state.status === 'open') throw new ValidationRequestError('the burn did not become final on Base, so nothing was presented; run this again', 'BURN_NOT_FINAL', { requestHash });
    const answered = state.status === 'answered';
    if (answered || now() >= deadline) {
      return {
        requestHash, status: answered ? 'answered' : 'presented', question, page,
        ...(answered ? { met: state.response === 100, response: Number(state.response) } : {}),
        requestTx: text(state.request_tx), responseTx: text(state.response_tx),
        ...(burn ? { burnTx: burn.txHash, burnAmountAtomic: burn.burnAmountAtomic } : {}),
      };
    }
    await sleep(4_000);
  }
}

// ---------------------------------------------------------------------------
// Checking a published answer (anyone)
// ---------------------------------------------------------------------------

export interface PublishedValidationAnswer {
  readonly agent_id: string;
  readonly request_hash: string;
  readonly validator: string;
  readonly question: { readonly field: string; readonly op: string; readonly text: string; readonly threshold?: number; readonly set?: readonly number[] };
  readonly met: boolean;
  readonly response: 0 | 100;
  readonly answered_at: number;
  readonly burn: { readonly token: string; readonly chain_id: number; readonly amount_atomic: string; readonly tx_hash?: string };
  readonly standing: Readonly<Record<string, number>>;
}

export type ValidationCheck =
  | { readonly valid: true; readonly answer: PublishedValidationAnswer;
      /** `registry`: Provian has since replaced the key that signed this, so its fingerprint in the registry, posted by Provian's own address, is the proof. */
      readonly proof: 'signature' | 'registry' }
  | { readonly valid: false; readonly reason: 'not_found' | 'bad_signature' | 'registry_mismatch' };

export interface VerifyValidationOptions {
  readonly rpcUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  /** The answer's bytes and Provian's keys, when already held. */
  readonly json?: string;
  readonly jwks?: readonly { kid: string; x?: string }[];
}

/**
 * The answer inside the signature, or null unless Provian signed exactly this. An answer never
 * expires, but a signing key can be replaced: `signed` is false when its key is no longer published.
 */
function readAnswer(json: string, keys: readonly { kid: string; x?: string }[]): { answer: PublishedValidationAnswer; signed: boolean } | null {
  try {
    const { answer, provian_jws } = JSON.parse(json) as { answer: PublishedValidationAnswer; provian_jws: string };
    const [header, payload, signature, extra] = provian_jws.split('.');
    const h = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as { alg?: unknown; kid?: unknown; typ?: unknown };
    if (extra !== undefined || h.alg !== 'EdDSA' || h.typ !== ANSWER_TYP || typeof h.kid !== 'string'
      || Buffer.from(payload, 'base64url').toString('utf8') !== JSON.stringify(answer)) return null;
    const x = keys.find((k) => k.kid === h.kid)?.x;
    if (!x) return { answer, signed: false };
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
    return verifySignature(null, Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, 'base64url')) ? { answer, signed: true } : null;
  } catch { return null; }
}

/**
 * Check a published answer: Provian's signature over it, and that the registry on Base holds this
 * exact answer from this validator. Free, with no account. Throws when either cannot be read.
 */
export async function verifyValidationAnswer(requestHash: string, opts: VerifyValidationOptions = {}): Promise<ValidationCheck> {
  if (!HASH_RE.test(requestHash)) return { valid: false, reason: 'not_found' };
  const fetchFn = guardedFetcher(opts.fetch);
  let json = opts.json;
  if (json === undefined) {
    const res = await fetchFn(`${PROVIAN_VALIDATIONS_URL}/${requestHash}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) return { valid: false, reason: 'not_found' };
    if (!res.ok) throw new ProvianError(`the answer could not be read (HTTP ${res.status})`, 'ANSWER_UNAVAILABLE');
    json = await res.text();
  }
  let keys = opts.jwks;
  if (!keys) {
    const res = await fetchFn(PROVIAN_JWKS_URL, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new ProvianError(`Provian's public keys could not be read (HTTP ${res.status})`, 'KEYS_UNAVAILABLE');
    keys = ((await res.json()) as { keys: { kid: string; x?: string }[] }).keys;
  }
  const read = readAnswer(json, keys);
  const answer = read?.answer;
  if (!answer || (!read.signed && String(answer.validator).toLowerCase() !== PROVIAN_VALIDATOR_ADDRESS.toLowerCase())
    || answer.request_hash !== requestHash || answer.response !== (answer.met ? 100 : 0)) return { valid: false, reason: 'bad_signature' };

  const res = await fetchFn(opts.rpcUrl ?? DEFAULT_BASE_RPC_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: ERC8004_VALIDATION_REGISTRY,
      data: encodeFunctionData({ abi: VALIDATION_ABI, functionName: 'getValidationStatus', args: [requestHash as Hex] }) }, 'latest'] }),
  });
  const body = await res.json() as { result?: unknown; error?: { message?: string } };
  if (typeof body.result !== 'string') {
    if (/reverted: unknown/i.test(body.error?.message ?? '')) return { valid: false, reason: 'registry_mismatch' };
    throw new ProvianError('the registry on Base could not be read', 'REGISTRY_UNAVAILABLE');
  }
  const [validator, agentId, response, responseHash] = decodeFunctionResult({ abi: VALIDATION_ABI, functionName: 'getValidationStatus', data: body.result as Hex });
  const same = validator.toLowerCase() === answer.validator.toLowerCase() && agentId.toString() === answer.agent_id
    && response === answer.response && responseHash.toLowerCase() === hashOf(json);
  return same ? { valid: true, answer, proof: read.signed ? 'signature' : 'registry' } : { valid: false, reason: 'registry_mismatch' };
}

/** One run of `ask-validator` as JSON, the same for both command lines. */
export function validationJson(out: ValidationResult): Record<string, unknown> & { status: string } {
  return {
    status: out.status, question: out.question,
    ...(out.status === 'answered' ? { answer: out.met ? 'yes' : 'no', response: out.response }
      : { note: 'Your presentation is in and Provian is posting the answer to Base. See it with check-validation; do not ask again.' }),
    page: out.page, request_hash: out.requestHash,
    request_tx: out.requestTx, request_tx_url: out.requestTx && `https://basescan.org/tx/${out.requestTx}`,
    response_tx: out.responseTx, response_tx_url: out.responseTx && `https://basescan.org/tx/${out.responseTx}`,
    ...(out.burnTx ? { burn_tx: out.burnTx, burn_amount_atomic: out.burnAmountAtomic } : {}),
  };
}

const CHECK_FAILURE = {
  not_found: 'Provian has published no answer under this request hash',
  bad_signature: "Provian's signature does not cover this answer",
  registry_mismatch: 'the registry on Base does not hold this answer',
} as const;

/** One `check-validation` as JSON. */
export function validationCheckJson(check: ValidationCheck): Record<string, unknown> & { status: string } {
  if (!check.valid) return { status: 'error', valid: false, reason: check.reason, error: CHECK_FAILURE[check.reason] };
  const a = check.answer;
  return {
    status: 'ok', valid: true, proof: check.proof, question: a.question.text, answer: a.met ? 'yes' : 'no', response: a.response, erc8004_agent_id: a.agent_id,
    answered_at: new Date(a.answered_at * 1000).toISOString(), standing: a.standing, burn: a.burn,
  };
}
