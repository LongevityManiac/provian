/**
 * Provian as an ERC-8004 validator: an agent asks one yes-or-no question about its own record, and
 * Provian posts the answer to the Validation Registry on Base.
 *
 *   open       the relay writes the request document and the exact bytes the registry call commits to
 *   (on Base)  the agent sends `validationRequest` naming Provian's validator, paying its own gas
 *   challenge  once that request is on Base, Provian signs an ordinary presentation challenge for it
 *   accept     the agent's burn-backed reputation presentation, checked like any gate would
 *   advance    when the burn is final, Provian signs the answer and posts it, paying its own gas
 *
 * The presentation is the existing one, burn included; nothing here reads a record without it.
 * Everything that can be refused is refused before the burn. The answer is 100 or 0.
 */
import crypto from 'crypto';
import { ethers } from 'ethers';
import type { Firestore } from 'firebase-admin/firestore';
import { assertBurnRowUsable, BURN_CONSUMPTIONS_COLLECTION, PVT_BURN_RECORDS_COLLECTION } from '../commons/burn-consumption';
import { isEconomicallyActiveProvenAddress, PROVEN_ADDRESSES_COLLECTION } from '../external-address/link';
import { burnFinalityOf } from '../presentation/burn-finality-state';
import { signChallengeEnvelope, type ChallengeEnvelope } from '../presentation/challenge';
import { applyReputationDisclosure, predicateMatchesRequest, type CanonicalPredicate } from '../presentation/disclosure';
import { loadCommerceAttestationKeys } from '../presentation/jws-key-material';
import { buildAgentPrincipal, type AgentPrincipalSource } from '../presentation/principal';
import { gateMomentFacts } from '../presentation/service';
import { loadPresentationSigningKey } from '../presentation/signer';
import { burnIdFor } from '../presentation/burn-record';
import { decodePresentationToken, encodePresentationToken, PRESENTATION_ISSUED_COLLECTION, VALIDATION_CHALLENGE_PREFIX, type Presentation } from '../presentation/types';
import { TRANSIENT_PRESENTATION_REFUSALS, verifyPresentation } from '../presentation/verify';
import { computeActorVocabulary, VocabularyUnavailableError } from '../presentation/vocabulary';
import { buildValidationAnswer, signValidationAnswer } from './answer';
import { parseQuestion, questionPredicate, questionText } from './question';
import {
  createValidationRegistry, ERC8004_CHAIN_ID, ERC8004_IDENTITY_REGISTRY, ERC8004_VALIDATION_REGISTRY,
  VALIDATION_INTERFACE, type OnchainValidation, type ValidationRegistry,
} from './registry';

export const ERC8004_VALIDATIONS_COLLECTION = 'erc8004_validations_v1';
/** One unanswered request per wallet, ERC-8004 ID and question, so asking again resumes it. */
export const ERC8004_OPEN_COLLECTION = 'erc8004_open_validations_v1';
export const VALIDATION_DOMAIN = 'provian.ai';
export const VALIDATION_TAG = 'provian:record';
export const VALIDATION_API_BASE = 'https://api.provian.ai/v1/validations';
export const VALIDATION_PAGE_BASE = 'https://provian.ai/validations/';
const CHALLENGE_TTL_SECONDS = 900;
const POST_RETRY_MS = 120_000;
/** Asking the same thing again gets the same answer for this long after the agent first read it, */
const ANSWER_RETRY_WINDOW_MS = 15 * 60_000;
/** or for this long if it never has: a run that was cut short comes back for an answer it paid for. */
const UNREAD_ANSWER_WINDOW_MS = 24 * 3_600_000;
const HASH_RE = /^0x[0-9a-f]{64}$/;
const MAX_UINT256 = (1n << 256n) - 1n;

export class ValidationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string = code) { super(message); }
}

interface AcceptedPresentation {
  readonly token_sha256: string;
  readonly burn_id: string;
  readonly burn_tx: string;
  readonly burn_amount_atomic: string;
  readonly met: boolean;
  readonly standing: Record<string, number>;
}

export type ValidationState = 'open' | 'presented' | 'answered' | 'refused';

export interface ValidationRow {
  readonly request_hash: string;
  /** The exact request document whose keccak256 is `request_hash`. */
  readonly request_json: string;
  readonly erc8004_agent_id: string;
  readonly question: CanonicalPredicate;
  readonly wallet_id: string;
  readonly created_at: number;
  readonly status: ValidationState;
  readonly request_tx?: string | null;
  readonly presentation?: AcceptedPresentation | null;
  /** The signed answer, byte for byte. Written once, then never changed. */
  readonly answer_json?: string;
  readonly answer_hash?: string;
  readonly response?: 0 | 100;
  readonly posting_until?: number;
  readonly response_tx?: string | null;
  readonly answered_at?: number;
  /** When the agent that asked first read the answer (ms). */
  readonly read_at?: number;
  readonly refusal?: string;
  /** How many burns for this request failed on Base. The next one is a new burn, not a retry of those. */
  readonly failed_burns?: number;
}

export interface ValidationDeps {
  readonly db: Firestore;
  readonly registry?: ValidationRegistry;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  /** Test seams: the live facts and the presentation verifier. */
  readonly vocabulary?: (wallet: AgentPrincipalSource) => Promise<Readonly<Record<string, number>>>;
  readonly verify?: typeof verifyPresentation;
}

const nowMs = (deps: ValidationDeps): number => (deps.now ?? Date.now)();
const registryOf = (deps: ValidationDeps): ValidationRegistry => deps.registry ?? createValidationRegistry(deps.env);
const rowRef = (db: Firestore, hash: string) => db.collection(ERC8004_VALIDATIONS_COLLECTION).doc(hash);
const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
/** Which request a burn was spent on. */
const burnRef = (db: Firestore, burnId: string) => db.collection(ERC8004_OPEN_COLLECTION).doc(`burn_${burnId}`);
const openRef = (db: Firestore, walletId: string, agentId: string, question: CanonicalPredicate) =>
  db.collection(ERC8004_OPEN_COLLECTION).doc(sha256(JSON.stringify([walletId, agentId, question])));

const requestValidator = (row: ValidationRow): string => (JSON.parse(row.request_json) as { validator: string }).validator;

export function isRequestHash(value: unknown): value is string {
  return typeof value === 'string' && HASH_RE.test(value);
}

/** A chain read that did not complete is never an answer about the chain. */
async function onBase<T>(read: Promise<T>): Promise<T> {
  try { return await read; } catch { throw new ValidationError(503, 'base_unavailable', 'Base could not be read; nothing changed, retry shortly'); }
}

function validatorOf(registry: ValidationRegistry): string {
  const address = registry.validatorAddress();
  if (!address) throw new ValidationError(503, 'validator_unavailable', 'the validator is not configured');
  return address;
}

/** The ID must belong to the agent's own Provian wallet or to a wallet it has proven it controls. */
async function requireOwnedId(deps: ValidationDeps, registry: ValidationRegistry, wallet: AgentPrincipalSource, agentId: string): Promise<{ owner: string; own: boolean }> {
  const owner = await onBase(registry.ownerOf(agentId));
  if (owner === null) throw new ValidationError(404, 'agent_id_not_found', `ERC-8004 ID ${agentId} does not exist on Base`);
  if (owner === wallet.address.toLowerCase()) return { owner, own: true };
  const proven = await deps.db.collection(PROVEN_ADDRESSES_COLLECTION).doc(owner).get();
  const record: unknown = proven.exists ? proven.data() : undefined;
  if (isEconomicallyActiveProvenAddress(record, owner) && record.agent_id === wallet.agent_id) return { owner, own: false };
  throw new ValidationError(403, 'agent_id_not_yours', `ERC-8004 ID ${agentId} belongs to neither this agent's Provian wallet nor a wallet it has linked`);
}

async function requireAnswerable(registry: ValidationRegistry): Promise<void> {
  if (!await onBase(registry.hasGas())) throw new ValidationError(503, 'validator_gas_unavailable', 'the validator cannot pay for an answer right now; do not burn, retry later');
}

/** What the record says now. Refuses a question no presentation could answer, before anything is spent. */
async function currentAnswer(deps: ValidationDeps, wallet: AgentPrincipalSource, question: CanonicalPredicate): Promise<boolean | null> {
  let facts: Readonly<Record<string, number>>;
  try {
    facts = await (deps.vocabulary ?? ((w) => computeActorVocabulary({ db: deps.db }, buildAgentPrincipal(w))))(wallet);
  } catch (error) {
    if (error instanceof VocabularyUnavailableError) throw new ValidationError(503, 'record_unavailable', 'the record could not be read; nothing changed, retry shortly');
    throw error;
  }
  const moment = gateMomentFacts({ device: { bound: false }, session_content: 'unknown' });
  const applied = applyReputationDisclosure({ ...facts, ...moment }, { redact: [], predicates: [questionPredicate(question)], share: [] });
  if (!applied.ok) throw new ValidationError(400, 'question_unanswerable', applied.error);
  // Facts about the presenting device exist only at the moment of presenting.
  return question.field in moment ? null : applied.disclosure.predicates[0].result;
}

export interface OpenedValidation {
  readonly request_hash: string;
  readonly status: ValidationState;
  readonly agent_id: string;
  readonly agent_id_owner: string;
  readonly question: string;
  /** What the agent's own record says right now, or null for a fact that exists only when presenting. */
  readonly current_answer: boolean | null;
  /** Counts up only when a burn failed on Base. An agent's burn for this request and attempt is always the same burn. */
  readonly attempt: number;
  /** The document `request_hash` commits to, byte for byte. */
  readonly request_json: string;
  /** The registry call the ID's owner sends on Base, or null once it is there. */
  readonly call: { readonly chain_id: number; readonly from: string; readonly to: string; readonly value: '0'; readonly data: string } | null;
}

export async function openValidation(deps: ValidationDeps, wallet: AgentPrincipalSource, body: unknown): Promise<OpenedValidation> {
  const input = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const agentId = typeof input.erc8004_agent_id === 'number' ? String(input.erc8004_agent_id) : input.erc8004_agent_id;
  if (typeof agentId !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(agentId) || BigInt(agentId) > MAX_UINT256) {
    throw new ValidationError(400, 'agent_id_invalid', 'erc8004_agent_id must be the agent’s ERC-8004 ID, a whole number');
  }
  const question = parseQuestion(input.question);
  if (!question) throw new ValidationError(400, 'question_invalid', 'question must be one predicate: { field, op: gte|gt|lte|lt|eq|in, threshold | set }');
  const registry = registryOf(deps);
  const validator = validatorOf(registry);
  const [{ owner }, answer] = await Promise.all([requireOwnedId(deps, registry, wallet, agentId), currentAnswer(deps, wallet, question)]);

  const createdAt = nowMs(deps);
  const fresh = JSON.stringify({
    schema: 'provian.erc8004-request/v1',
    validation_registry: `eip155:${ERC8004_CHAIN_ID}:${ERC8004_VALIDATION_REGISTRY}`,
    identity_registry: `eip155:${ERC8004_CHAIN_ID}:${ERC8004_IDENTITY_REGISTRY}`,
    validator,
    agent_id: agentId,
    question: { ...question, text: questionText(question) },
    created_at: Math.floor(createdAt / 1000),
    nonce: crypto.randomBytes(32).toString('hex'),
  });
  const freshHash = ethers.keccak256(ethers.toUtf8Bytes(fresh));
  const pointer = openRef(deps.db, wallet.id, agentId, question);
  const paid = input.burn_tx_hash === undefined ? null : await requestOfBurn(deps, wallet, input.burn_tx_hash);
  const row = paid && paid.erc8004_agent_id === agentId && JSON.stringify(paid.question) === JSON.stringify(question) ? paid : await deps.db.runTransaction(async (tx) => {
    const current = (await tx.get(pointer)).data()?.request_hash as unknown;
    if (isRequestHash(current)) {
      const existing = (await tx.get(rowRef(deps.db, current))).data() as ValidationRow | undefined;
      // An open request written for an earlier validator address can no longer be answered.
      if (existing?.status === 'answered' && createdAt < (existing.read_at !== undefined
        ? existing.read_at + ANSWER_RETRY_WINDOW_MS : (existing.answered_at ?? 0) * 1000 + UNREAD_ANSWER_WINDOW_MS)) return existing;
      if (existing && (existing.status === 'presented' || (existing.status === 'open' && requestValidator(existing) === validator))) return existing;
    }
    const created: ValidationRow = {
      request_hash: freshHash, request_json: fresh, erc8004_agent_id: agentId, question,
      wallet_id: wallet.id, created_at: createdAt, status: 'open',
    };
    tx.create(rowRef(deps.db, freshHash), created as unknown as FirebaseFirestore.DocumentData);
    tx.set(pointer, { request_hash: freshHash });
    return created;
  });
  const sent = row.status !== 'open' || await onBase(registry.status(row.request_hash)) !== null;
  if (!sent) await requireAnswerable(registry);
  return {
    request_hash: row.request_hash, status: row.status, agent_id: agentId, agent_id_owner: owner,
    question: questionText(question), current_answer: answer, request_json: row.request_json, attempt: row.failed_burns ?? 0,
    call: sent ? null : {
      chain_id: ERC8004_CHAIN_ID, from: owner, to: ERC8004_VALIDATION_REGISTRY, value: '0',
      data: VALIDATION_INTERFACE.encodeFunctionData('validationRequest', [
        requestValidator(row), agentId, `${VALIDATION_API_BASE}/${row.request_hash}/request`, row.request_hash,
      ]),
    },
  };
}

async function ownRow(deps: ValidationDeps, wallet: AgentPrincipalSource, requestHash: string): Promise<ValidationRow> {
  const row = await readValidation(deps.db, requestHash);
  if (!row || row.wallet_id !== wallet.id) throw new ValidationError(404, 'validation_not_found');
  return row;
}

export async function readValidation(db: Firestore, requestHash: string): Promise<ValidationRow | null> {
  if (!isRequestHash(requestHash)) return null;
  const snap = await rowRef(db, requestHash).get();
  return snap.exists ? snap.data() as ValidationRow : null;
}

function matches(onchain: OnchainValidation, validator: string, row: ValidationRow): boolean {
  return onchain.validator === validator.toLowerCase() && onchain.agentId === row.erc8004_agent_id;
}

/** Close a request unanswered, but only from the state the decision was made in. */
async function refuse(deps: ValidationDeps, row: ValidationRow, refusal: string): Promise<void> {
  await changeFrom(deps, row, { status: 'refused', refusal });
}

/** Write only if the request still holds the status and presentation this run read, and no post is in flight. */
async function changeFrom(deps: ValidationDeps, seen: ValidationRow, change: Record<string, unknown>): Promise<void> {
  const ref = rowRef(deps.db, seen.request_hash);
  await deps.db.runTransaction(async (tx) => {
    const live = (await tx.get(ref)).data() as ValidationRow;
    if (live.status !== seen.status || live.presentation?.token_sha256 !== seen.presentation?.token_sha256
      || (live.posting_until ?? 0) > nowMs(deps)) return;
    tx.update(ref, change);
  });
}

/** Sign the presentation challenge for a request that is on Base. The agent burns only against this. */
export async function challengeValidation(deps: ValidationDeps, wallet: AgentPrincipalSource, requestHash: string): Promise<ChallengeEnvelope> {
  const row = await ownRow(deps, wallet, requestHash);
  if (row.status !== 'open') throw new ValidationError(409, `validation_${row.status}`, 'this request takes no further presentation; do not burn');
  const registry = registryOf(deps);
  const validator = validatorOf(registry);
  const onchain = await onBase(registry.status(requestHash));
  if (!onchain) throw new ValidationError(425, 'request_not_on_base', 'the validation request is not on Base yet; do not burn, retry shortly');
  if (!matches(onchain, validator, row)) {
    await refuse(deps, row, 'request_hash_taken');
    throw new ValidationError(409, 'request_hash_taken', 'the registry holds a different request under this hash; do not burn, ask again for a new one');
  }
  await requireOwnedId(deps, registry, wallet, row.erc8004_agent_id);
  await requireAnswerable(registry);
  const signing = loadPresentationSigningKey(deps.env);
  if (!signing.ok) throw new ValidationError(503, 'validator_unavailable', 'the validator cannot sign right now');
  if (!row.request_tx) {
    const tx = await registry.findTransaction('ValidationRequest', requestHash, onchain.lastUpdate).catch(() => null);
    if (tx) await rowRef(deps.db, requestHash).update({ request_tx: tx });
  }
  const issuedAt = Math.floor(nowMs(deps) / 1000);
  return signChallengeEnvelope({
    audience: VALIDATION_DOMAIN,
    challenge: `${challengePrefix(requestHash)}${crypto.randomBytes(32).toString('hex')}`,
    requester: { type: 'domain', id: VALIDATION_DOMAIN, kid: signing.key.kid },
    presenter: wallet.address.toLowerCase(),
    issuedAt, expiresAt: issuedAt + CHALLENGE_TTL_SECONDS,
    predicates: [questionPredicate(row.question)], disclosures: [],
  }, signing.key.privateKey);
}

const challengePrefix = (requestHash: string): string => `${VALIDATION_CHALLENGE_PREFIX}${requestHash}:`;
const CHALLENGE_RE = /^erc8004-validation:(0x[0-9a-f]{64}):/;

/** Take the presentation. Verified with the same expectations any gate would set for its own challenge. */
export async function acceptValidationPresentation(deps: ValidationDeps, wallet: AgentPrincipalSource, requestHash: string, token: unknown): Promise<void> {
  if (typeof token !== 'string' || token.length === 0 || token.length > 256 * 1024) throw new ValidationError(400, 'token_required');
  const row = await ownRow(deps, wallet, requestHash);
  const digest = sha256(token);
  if (row.presentation?.token_sha256 === digest) return;
  if (row.status !== 'open') throw new ValidationError(409, `validation_${row.status}`);
  const presentation = decodePresentationToken(token);
  if (!presentation) throw new ValidationError(403, 'reputation_presentation_required');
  await takePresentation(deps, wallet, row, presentation, Math.floor(nowMs(deps) / 1000));
}

/**
 * The relay issued a presentation for one of its own validation challenges: take it now, so a reply
 * the agent never receives does not strand its burn. The agent handing it over as well changes nothing.
 */
export async function takeIssuedPresentation(deps: ValidationDeps, wallet: AgentPrincipalSource, presentation: Presentation): Promise<void> {
  const requestHash = CHALLENGE_RE.exec(String(presentation.payload.chal))?.[1];
  if (presentation.payload.aud !== VALIDATION_DOMAIN || !requestHash) return;
  const row = await readValidation(deps.db, requestHash);
  if (!row || row.wallet_id !== wallet.id || row.status !== 'open') return;
  await takePresentation(deps, wallet, row, presentation, Math.floor(nowMs(deps) / 1000));
}

/** The request a burn was already spent on. If only the reply to its presentation was lost, it is taken now. */
async function requestOfBurn(deps: ValidationDeps, wallet: AgentPrincipalSource, burnTx: unknown): Promise<ValidationRow | null> {
  if (typeof burnTx !== 'string' || !/^0x[0-9a-f]{64}$/i.test(burnTx)) throw new ValidationError(400, 'burn_tx_hash_invalid');
  const burnId = burnIdFor('base', burnTx);
  const mine = async (hash: unknown): Promise<ValidationRow | null> => {
    const row = await readValidation(deps.db, String(hash));
    return row?.wallet_id === wallet.id ? row : null;
  };
  const known = await burnRef(deps.db, burnId).get();
  if (known.exists) return mine(known.data()?.request_hash);
  const issued = (await deps.db.collection(PRESENTATION_ISSUED_COLLECTION).doc(burnId).get()).data();
  if (issued?.wallet_id !== wallet.id || typeof issued.presentation_json !== 'string') return null;
  const presentation = JSON.parse(issued.presentation_json) as Presentation;
  const row = await mine(CHALLENGE_RE.exec(String(presentation.payload.chal))?.[1]);
  if (row?.status !== 'open') return row;
  // The relay's own copy, judged at the moment it was issued: only the reply was late.
  await takePresentation(deps, wallet, row, presentation, presentation.payload.iat);
  return mine(row.request_hash);
}

/** The agent has now read its answer, so asking the same thing later is a new question. */
export async function markAnswerRead(deps: ValidationDeps, row: ValidationRow): Promise<void> {
  if (row.status === 'answered' && row.read_at === undefined) await rowRef(deps.db, row.request_hash).update({ read_at: nowMs(deps) });
}

async function takePresentation(deps: ValidationDeps, wallet: AgentPrincipalSource, row: ValidationRow, presentation: Presentation, atSeconds: number): Promise<void> {
  const requestHash = row.request_hash;
  const digest = sha256(encodePresentationToken(presentation));
  if (presentation.tier !== 'reputation') throw new ValidationError(403, 'reputation_presentation_required');
  const challenge: unknown = presentation.payload?.chal;
  // The relay co-signs a presentation naming provian.ai only after verifying provian.ai's own signature
  // over this challenge, and the prefix ties that challenge to this one request.
  if (typeof challenge !== 'string' || !challenge.startsWith(challengePrefix(requestHash))) throw new ValidationError(403, 'challenge_mismatch');
  const keys = loadCommerceAttestationKeys(deps.env ?? process.env);
  if (!keys.ok) throw new ValidationError(503, 'presentation_keys_unavailable');
  const question = questionPredicate(row.question);
  const checked = await (deps.verify ?? verifyPresentation)(presentation, {
    publicKeys: keys.keys, expectedAudience: VALIDATION_DOMAIN, expectedChallenge: challenge,
    expectedPredicates: [question], expectedPresenter: wallet.id,
    expectedRequester: { type: 'domain', id: VALIDATION_DOMAIN },
    nowSeconds: atSeconds,
  });
  if (!checked.valid) throw new ValidationError(TRANSIENT_PRESENTATION_REFUSALS.has(checked.reason) ? 503 : 403, checked.reason);
  const result = checked.predicates?.find((p) => predicateMatchesRequest(p, question));
  if (!result || !checked.standing) throw new ValidationError(403, 'question_not_answered');

  const burnId = checked.presentation_id;
  await deps.db.runTransaction(async (tx) => {
    const ref = rowRef(deps.db, requestHash);
    const [current, burnSnap, consumed] = await Promise.all([
      tx.get(ref),
      tx.get(deps.db.collection(PVT_BURN_RECORDS_COLLECTION).doc(burnId)),
      tx.get(deps.db.collection(BURN_CONSUMPTIONS_COLLECTION).doc(burnId)),
    ]);
    const live = current.data() as ValidationRow;
    if (live.presentation?.token_sha256 === digest) return;
    if (live.status !== 'open') throw new ValidationError(409, `validation_${live.status}`);
    const burn = burnSnap.data();
    // Issuing the presentation already held the burn to the reputation floor.
    assertBurnRowUsable(burn, wallet.id, 0n);
    if (consumed.data()?.product !== 'presentation' || consumed.data()?.wallet_id !== wallet.id) throw new ValidationError(403, 'burn_not_consumed_by_presentation');
    const accepted: AcceptedPresentation = {
      token_sha256: digest, burn_id: burnId, burn_tx: String(burn.tx_hash), burn_amount_atomic: String(burn.amount_atomic),
      met: result.result, standing: checked.standing as Record<string, number>,
    };
    tx.update(ref, { status: 'presented', presentation: accepted });
    tx.set(burnRef(deps.db, burnId), { request_hash: requestHash });
  });
}

/**
 * Move one accepted request toward its answer, as far as it can go now. Safe to repeat and to run
 * twice at once: the answer is signed once, and posting the same bytes again changes nothing.
 */
export async function advanceValidation(deps: ValidationDeps, requestHash: string): Promise<ValidationRow | null> {
  const row = await readValidation(deps.db, requestHash);
  if (!row || row.status !== 'presented' || !row.presentation) return row;
  const ref = rowRef(deps.db, requestHash);
  const registry = registryOf(deps);

  if (row.answer_hash) {
    const onchain = await onBase(registry.status(requestHash));
    if (onchain && onchain.responseHash === row.answer_hash && onchain.response === row.response) {
      const tx = await registry.findTransaction('ValidationResponse', requestHash, onchain.lastUpdate).catch(() => null);
      await ref.update({ status: 'answered', answered_at: onchain.lastUpdate, response_tx: tx ?? row.response_tx ?? null });
      return readValidation(deps.db, requestHash);
    }
    // A post is in flight. Only once it has had its time is there anything else to decide.
    if ((row.posting_until ?? 0) > nowMs(deps)) return row;
  } else {
    const burn = (await deps.db.collection(PVT_BURN_RECORDS_COLLECTION).doc(row.presentation.burn_id).get()).data();
    const finality = burnFinalityOf(burn);
    if (finality === 'failed') {
      // The burn never settled, so nothing was presented. The same request can take another.
      await changeFrom(deps, row, { status: 'open', presentation: null, failed_burns: (row.failed_burns ?? 0) + 1 });
      return readValidation(deps.db, requestHash);
    }
    if (finality !== 'final') return row;
  }

  // Asked again before every post, not only the first: an answer that could not be sent for a while
  // must not land on an ID that has moved.
  const validator = validatorOf(registry);
  if (requestValidator(row).toLowerCase() !== validator.toLowerCase()) {
    // Only the address the request names can answer it, and that key is gone. Drain before replacing a key.
    await refuse(deps, row, 'validator_replaced');
    return readValidation(deps.db, requestHash);
  }
  const wallet = (await deps.db.collection('agent_wallets').doc(row.wallet_id).get()).data() as AgentPrincipalSource | undefined;
  if (!wallet) throw new ValidationError(503, 'wallet_unavailable');
  let owned: { own: boolean };
  try {
    owned = await requireOwnedId(deps, registry, wallet, row.erc8004_agent_id);
  } catch (error) {
    if (!(error instanceof ValidationError) || error.status === 503) throw error;
    await refuse(deps, row, error.code);
    return readValidation(deps.db, requestHash);
  }

  const signing = loadPresentationSigningKey(deps.env);
  if (!signing.ok) throw new ValidationError(503, 'validator_unavailable');
  const { met, standing, burn_tx, burn_amount_atomic } = row.presentation;
  const answer = buildValidationAnswer({
    validator, agent_id: row.erc8004_agent_id, request_hash: requestHash,
    question: { ...row.question, text: questionText(row.question) }, met, standing,
    answered_at: Math.floor(nowMs(deps) / 1000),
    // A linked wallet's ID never leads to the agent's Provian wallet through the burn.
    burn: { token: 'PVT', chain_id: ERC8004_CHAIN_ID, amount_atomic: burn_amount_atomic, ...(owned.own ? { tx_hash: burn_tx } : {}) },
  });
  const built = { ...signValidationAnswer(answer, signing.key), response: answer.response };
  // The first run to get here signs the answer for good and takes the turn to post it.
  const post = await deps.db.runTransaction(async (tx) => {
    const live = (await tx.get(ref)).data() as ValidationRow;
    if (live.status !== 'presented' || live.presentation?.token_sha256 !== row.presentation?.token_sha256 || (live.posting_until ?? 0) > nowMs(deps)) return null;
    const signed = live.answer_hash ? { hash: live.answer_hash, response: live.response as 0 | 100 } : { hash: built.hash, response: built.response };
    tx.update(ref, { posting_until: nowMs(deps) + POST_RETRY_MS, ...(live.answer_hash ? {} : { answer_json: built.json, answer_hash: built.hash, response: built.response }) });
    return signed;
  });
  if (post) {
    const tx = await registry.respond({
      requestHash, response: post.response, responseHash: post.hash,
      responseUri: `${VALIDATION_API_BASE}/${requestHash}`, tag: VALIDATION_TAG,
    });
    await ref.update({ response_tx: tx });
  }
  return readValidation(deps.db, requestHash);
}

/** Finish answers whose agent stopped asking. One that cannot move never holds up the rest. */
export async function sweepValidations(deps: ValidationDeps): Promise<{ waiting: number; answered: number; failed: number }> {
  const waiting = await deps.db.collection(ERC8004_VALIDATIONS_COLLECTION).where('status', '==', 'presented').limit(100).get();
  let answered = 0; let failed = 0;
  for (const doc of waiting.docs) {
    try {
      if ((await advanceValidation(deps, doc.id))?.status === 'answered') answered += 1;
    } catch (error) {
      failed += 1;
      console.error(`[ERC8004] answer ${doc.id} did not advance:`, error instanceof Error ? error.message : 'unknown');
    }
  }
  return { waiting: waiting.docs.length, answered, failed };
}

/** What anyone may read about a request: where it stands, and its transactions. */
export function publicValidationStatus(row: ValidationRow): Record<string, unknown> {
  return {
    request_hash: row.request_hash, status: row.status, agent_id: row.erc8004_agent_id, question: questionText(row.question),
    request_tx: row.request_tx ?? null, response_tx: row.response_tx ?? null,
    ...(row.status === 'answered' ? { response: row.response, response_hash: row.answer_hash, answered_at: row.answered_at,
      page: `${VALIDATION_PAGE_BASE}?id=${row.request_hash}` } : {}),
    ...(row.status === 'refused' ? { reason: row.refusal } : {}),
  };
}
