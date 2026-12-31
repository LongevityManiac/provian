/**
 * Burn-to-present production service — consume a verified on-chain PVT burn and
 * produce a signed, requester-bound, fresh, single-use presentation.
 *
 * SYMMETRIC across humans and agents: the caller passes a {@link PresenterPrincipal}
 * built from either a human first-party wallet (wallet-auth) or an agent sovereign
 * wallet (agent-auth). The burn, the ledger, the binding, the disclosure, and the
 * signing are identical; only the principal and the PoP scheme differ.
 *
 * Ordering is fail-closed and matches the other burn products: SIGN LOCALLY FIRST
 * (deterministic, cannot fail on external state), then consume the burn + write
 * the presentation record ATOMICALLY in one Firestore transaction through the
 * GLOBAL single-use `burn_consumptions` ledger. If the burn is already spent the
 * transaction throws and no presentation is returned; the locally-signed token is
 * discarded, never emitted.
 */

import { isHalted, PRESENTER_HALTED } from '../agent-wallet/owner-halt';
import { isGateAudience } from './gate-audience';
import crypto from 'crypto';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import {
  BURN_CONSUMPTIONS_COLLECTION,
  PVT_BURN_RECORDS_COLLECTION,
  BurnConsumptionError,
  BURN_ALREADY_CONSUMED,
  INSUFFICIENT_BURN_AMOUNT,
  assertBurnRowUsable,
  resolvePresentationFloorAtomic,
  buildBurnConsumptionMarker,
  isBurnId,
} from '../commons/burn-consumption';
import {
  applyReputationDisclosure,
  canonicalReputationDirective,
  type DisclosureDirective,
  normalizePredicateRequests,
} from './disclosure';
import { computeActorVocabulary, VocabularyUnavailableError } from './vocabulary';
import { proveMeterFact } from '../meter/meter-fact-proof';
import { canonicalPeAnchorReadContract, type PeAnchorVerifyContract } from './anchor-contract';
import {
  loadPresentationSigningKey,
  signReputationPresentation,
  signPeFactCosign,
} from './signer';
import {
  PRESENTATION_ISSUER,
  PRESENTATION_VERSION,
  PRESENTATION_VERSION_SIGNED_CHALLENGE,
  normalizeRequester,
  PRESENTATION_MIN_TTL_SECONDS,
  PRESENTATION_MAX_TTL_SECONDS,
  PRESENTATION_CLOCK_SKEW_SECONDS,
  PRESENTATION_CHALLENGE_MIN_LEN,
  PRESENTATION_CHALLENGE_MAX_LEN,
  PRESENTATION_AUDIENCE_MAX_LEN,
  COMMONS_PRESENTATIONS_COLLECTION,
  PRESENTATION_ISSUED_COLLECTION,
  VALIDATION_CHALLENGE_PREFIX,
  VALIDATION_PRESENTATION_KEPT_MS,
  buildPeFactCosignPayload,
  MAX_PE_FACT_CLAIMS,
  claimsDigest,
  presentationBindingString,
  type Presentation,
  type PresentationPayload,
  type PresenterPop,
  type PeFactClaim,
  type PeFactProof,
} from './types';
import { verifyPresenterPop } from './verify';
import { RAIL_COMMONS_AUDIENCE } from '../rail/handshake';
import { resolveRailHandshakeConfig } from '../rail/invalidation';
import { talkingPassLiveForBurn } from '../commons/speech-window';
import { recordFirstPartyBurn, burnIdFor, BURN_RECORD_MAX_WAIT_MS, type BurnRecordDeps } from './burn-record';
import {
  challengeMinimumBurnAtomic,
  parseChallengeEnvelope,
  isSignedChallenge,
  verifyChallengeEnvelope,
  type ChallengeEnvelope,
  type FetchRequesterKeys,
} from './challenge';
import { fetchRequesterKeysGuarded } from './requester-keys';
import {
  parseDeviceStatement,
  verifyDeviceStatement,
  type DeviceStatement,
} from './device-statement';
import { readDeviceContinuity } from './device-continuity';
import { jwkThumbprint, parseRequestKeyJwk, type Ed25519PublicJwk } from './request-key';
import { deviceRef, loadStandingHandleSecret, presenterHandle } from '../standing-feed/handles';
import { gateFactFields, type PresentationGateFacts } from './types';
import { loadCommerceAttestationKeys } from './jws-key-material';
import { predicateMatchesRequest } from './disclosure';
import type { PresentationRequester } from './types';
import {
  parseDisclosureAnswers,
  disclosureRequestMatches,
  canonicalDisclosureAnswers,
  type CanonicalDisclosureRequest,
  type DisclosureAnswer,
  type DisclosedRecord,
} from './disclosure-request';
import { buildDisclosedRecord } from './disclosure-records';

// Re-exported from the light types module (its canonical home). Kept here so
// existing `import { COMMONS_PRESENTATIONS_COLLECTION } from './service'` callers
// are unaffected; lightweight readers should import it from './types' directly.
export { COMMONS_PRESENTATIONS_COLLECTION };

// Max PE-fact claims per presentation. Canonical home is ./types (imported above)
// so issuance here and verification in ./verify share ONE literal; re-exported
// for any existing `import { MAX_PE_FACT_CLAIMS } from './service'` caller.
export { MAX_PE_FACT_CLAIMS };

export interface PresenterPrincipal {
  readonly kind: 'agent' | 'human';
  /** The wallet id the burn was recorded under (agent wallet id / human wallet id). */
  readonly walletId: string;
  /** Sovereign / first-party EVM address (lowercased 0x…) — the burning address
   *  and the presenter identity the PoP binds to. */
  readonly address: string;
  /** The pe_history `userId` this principal's PEs are attributed to (agent_id for
   *  an agent, user_id for a human) — used to guard PE-fact ownership. */
  readonly peOwnerUserId: string;
  /** Server-authenticated full reputation facts (never client-supplied). */
  readonly standing: Readonly<Record<string, number>>;
  /** Agent only: the 64-byte uncompressed secp256k1 public key (128 hex). */
  readonly publicKeyHex?: string;
}

export interface ProducePresentationCommon {
  readonly principal: PresenterPrincipal;
  /**
   * The read-only pre-burn preflight. A device statement commits to the burn, so a preflight cannot
   * carry one: it skips only the device-binding requirement, which issuance enforces before the
   * burn is consumed.
   */
  readonly proofPreflight?: boolean;
  readonly burnId: string;
  /** Requester (audience) — requester-supplied. */
  readonly audience: string;
  /** Requester-supplied challenge (their fresh nonce). */
  readonly challenge: string;
  /** Presenter-chosen issued-at (unix seconds). Validated fresh vs server now. */
  readonly iat: number;
  /** Presenter-chosen expiry (unix seconds). Window validated in [MIN, MAX]. */
  readonly exp: number;
  /** Presenter-chosen unique presentation id. */
  readonly jti: string;
  /** The presenter's signature over the canonical binding (live-possession proof). */
  readonly pop: PresenterPop;
  /** the requester's SIGNED challenge envelope. When present the relay verifies it before
   * anything is consumed and issues a v2 presentation naming the verified requester. */
  readonly challengeEnvelope?: ChallengeEnvelope;
  readonly nowSeconds?: number;
  /**
   * pipelining: resolves when the backing burn is recorded — accepted at one-block inclusion,
   * (null) or has failed to be (the refusal). Everything that does not depend on the moment of issuance — the
   * request validation, the signed-challenge check, the pe_fact anchor proofs, the presenter's
   * proof of possession — runs BEFORE it, overlapping the chain wait; the live vocabulary, the
   * signing and the burn consumption run AFTER it. Absent: the burn was recorded beforehand.
   */
  readonly burnGate?: () => Promise<ProduceFailure | null>;
  /** A device statement from secure hardware that witnessed the presenter's work, committed to the
   *  binding. Absent: the presentation states it is not device-bound. */
  readonly deviceStatement?: DeviceStatement;
  /** An Ed25519 request-signing key the presenter binds (its thumbprint is in the binding). */
  readonly requestKey?: Ed25519PublicJwk;
}

/** One disclosed record as the PRESENTER supplies it: the PE and its two-hop proof beside the identity. */
export interface SuppliedDisclosedRecord {
  readonly pe_id: string;
  readonly pe_hash: string;
  readonly pe?: unknown;
  readonly inclusion?: unknown;
}

/** The presenter's answer to one requester-named disclosure request. */
export interface SuppliedDisclosureAnswer {
  readonly request: CanonicalDisclosureRequest;
  readonly election: 'disclosed' | 'declined';
  readonly records?: readonly SuppliedDisclosedRecord[];
}

export interface ProduceReputationInput extends ProducePresentationCommon {
  readonly directive: DisclosureDirective;
  /** Requester-named disclosures: elections + the PEs put forward, proven here. */
  readonly disclosures?: readonly SuppliedDisclosureAnswer[];
}

export interface ProducePeFactInput extends ProducePresentationCommon {
  /** The PEs to present, each with its OWN anchored envelope_hash so the presenter
   *  signs the exact content it vouches for (the server cross-checks against chain). */
  readonly peFacts: readonly {
    pe_id: string;
    envelope_hash: string;
    /** PE METER: the PE itself and its two-hop inclusion proof, held by the presenter. */
    pe?: unknown;
    inclusion?: unknown;
  }[];
}

export type ProduceFailure = {
  ok: false; status: number; error: string; reason?: string;
  /** a pipelined call's burn id, when its burn WAS recorded (reusable by a retry). */
  burnId?: string;
};
export type ProducePresentationResult =
  | { ok: true; presentation: Presentation }
  | ProduceFailure;

interface ServiceDeps {
  readonly db: Firestore;
  readonly env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  /** Test seam: the live vocabulary computation (defaults to {@link computeActorVocabulary}). */
  readonly vocabulary?: (principal: PresenterPrincipal) => Promise<Readonly<Record<string, number>>>;
  /** test seam: a domain requester's key fetch (defaults to the SSRF-guarded fetcher). */
  readonly fetchRequesterKeys?: FetchRequesterKeys;
  /** test seam: the pipelined burn recorder's probe / clock / verifier (defaults: production). */
  readonly burnRecord?: Pick<BurnRecordDeps, 'probe' | 'sleep' | 'now' | 'verify'>;
  /** PE METER test seam: the PEAnchor read contract a presented metered PE is proven against. */
  readonly peAnchor?: PeAnchorVerifyContract | null;
  /** TEST SEAM ONLY: the hardware verifier context a disclosed record's witness is re-admitted under. */
  readonly hardware?: Pick<import('../hardware/types').HardwareVerifyContext, 'rootsOverride' | 'fetch'>;
  /** TEST SEAM ONLY: the device-statement hardware context (pinned roots, App Attest registry). */
  readonly deviceHardware?: import('./device-statement').VerifyDeviceStatementDeps['hardware'];
}

/** Machine-readable refusal for a presentation to `provian:commons` under the talking-pass floor. */
export const TALKING_PASS_BELOW_FLOOR_REASON = 'talking_pass_below_floor';

/**
 * The minimum burn a presentation must consume. A presentation to `provian:commons` opens the
 * Commons talking pass, which takes the reputation-tier floor (15 PVT at launch) for humans and
 * agents alike, whatever the tier; every other presentation takes its own tier's floor, or the burn its
 * signed challenge requires when that is more. A smaller burn is refused before it is consumed.
 */
export async function presentationMinBurnAtomic(
  db: Pick<Firestore, 'collection'>,
  tier: 'pe_fact' | 'reputation',
  audience: string,
  /** The burn the verified signed challenge requires, when it names one. */
  requiredAtomic: bigint = 0n,
): Promise<{ minBurnAtomic: bigint; talkingPass: boolean }> {
  const floor = await resolvePresentationFloorAtomic(db, tier);
  const tierFloor = requiredAtomic > floor ? requiredAtomic : floor;
  if (audience !== RAIL_COMMONS_AUDIENCE) return { minBurnAtomic: tierFloor, talkingPass: false };
  const passFloor = tier === 'reputation' ? tierFloor : await resolvePresentationFloorAtomic(db, 'reputation');
  return { minBurnAtomic: passFloor > tierFloor ? passFloor : tierFloor, talkingPass: true };
}

function talkingPassBelowFloorMessage(minBurnAtomic: bigint): string {
  const whole = minBurnAtomic / 10n ** 18n;
  const frac = (minBurnAtomic % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
  const floor = frac ? `${whole}.${frac}` : whole.toString();
  return `a Commons talking pass takes a burn of at least ${floor} PVT, for humans and agents alike; this burn is `
    + `smaller and was not consumed: burn ${floor} PVT and present it to provian:commons `
    + '(agents: `provian speech-window --open`)';
}

function fail(status: number, error: string, reason?: string): ProduceFailure {
  return { ok: false, status, error, reason };
}

/** The moment facts a gate reads, as vocabulary numbers (so a requester can name predicates on them). */
export function gateMomentFacts(g: PresentationGateFacts): Record<string, number> {
  const d = g.device;
  return {
    'device.bound': d.bound ? 1 : 0,
    'device.continuity_days': d.bound ? d.continuity_days : 0,
    'device.witnessed_share_bps': d.bound ? d.witnessed_share_bps : 0,
    'device.non_exportability': d.bound ? (d.non_exportability === 'attested' ? 2 : 1) : 0,
    'session.content': g.session_content === 'clean' ? 2 : g.session_content === 'tainted' ? 1 : 0,
  };
}

/**
 * Resolve the gate-facing facts: verify the device statement against the binding the relay computed
 * (and the device's continuity), state `bound: false` without one, and refuse when the signed
 * challenge required binding. Runs after the presenter's PoP and BEFORE the burn gate, so every
 * refusal here leaves the burn unconsumed.
 */
async function resolveGateFacts(
  deps: ServiceDeps,
  input: ProducePresentationCommon,
  binding: string,
): Promise<{ ok: true; gate: PresentationGateFacts } | ProduceFailure> {
  const { principal } = input;
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const secret = loadStandingHandleSecret(deps.env ?? process.env);
  let device: PresentationGateFacts['device'] = { bound: false };
  let sessionContent: PresentationGateFacts['session_content'] = 'unknown';
  if (input.deviceStatement) {
    const verdict = await verifyDeviceStatement(
      { db: deps.db, nowSeconds, proofPreflight: input.proofPreflight, ...(deps.deviceHardware ? { hardware: deps.deviceHardware } : {}) },
      { kind: principal.kind, walletId: principal.walletId, peOwnerUserId: principal.peOwnerUserId },
      input.deviceStatement,
      binding,
    );
    if (verdict.ok !== true) {
      const status = verdict.reason === 'device_not_presenters' || verdict.reason === 'device_revoked' ? 403 : 400;
      return fail(status, `the device statement did not verify (${verdict.reason}); the burn was not consumed`, verdict.reason);
    }
    let continuity;
    try {
      continuity = await readDeviceContinuity(deps.db, principal, verdict.verified.device_id, verdict.verified.device, nowSeconds * 1000);
    } catch {
      return fail(503, 'device continuity could not be read; no presentation was issued and the burn was not consumed', 'device_continuity_unavailable');
    }
    device = {
      bound: true,
      scheme: verdict.verified.scheme,
      non_exportability: verdict.verified.non_exportability,
      continuity_days: continuity.continuity_days,
      witnessed_share_bps: continuity.witnessed_share_bps,
      bound_via: continuity.bound_via,
      ...(secret ? { device_ref: deviceRef(secret, verdict.verified.device_id) } : {}),
    };
    // Session content comes only from the observer's signed statement — never from the presenter body.
    sessionContent = verdict.verified.session?.content ?? 'unknown';
  } else if (input.challengeEnvelope?.require?.device_binding === true && isSignedChallenge(input.challengeEnvelope)) {
    return fail(400, 'the requester requires a device-bound presentation; present a device statement (the burn was not consumed)', 'device_binding_required');
  }
  let standingHandle: string | undefined;
  if (secret) {
    let epoch = 0;
    if (principal.kind === 'agent') {
      try {
        const w = await deps.db.collection('agent_wallets').doc(principal.walletId).get();
        const rc = w.exists ? (w.data() as Record<string, unknown>).rotation_count : 0;
        epoch = typeof rc === 'number' && Number.isSafeInteger(rc) && rc >= 0 ? rc : 0;
      } catch {
        return fail(503, 'the presenter key epoch could not be read; the burn was not consumed', 'key_epoch_unavailable');
      }
    }
    standingHandle = presenterHandle(secret, principal.walletId, epoch);
  }
  return { ok: true, gate: {
    device,
    session_content: sessionContent,
    ...(input.requestKey ? { request_key_thumbprint: jwkThumbprint(input.requestKey) } : {}),
    ...(standingHandle ? { standing_handle: standingHandle } : {}),
  } };
}

/**
 * wait at the burn gate (when there is one), then re-check freshness. The presentation and
 * the signed challenge were fresh when the call arrived; they must still be fresh at issuance, which
 * now comes after the chain wait. Neither refusal consumes the burn — it stays recorded for a retry.
 */
async function passBurnGate(
  deps: ServiceDeps,
  input: ProducePresentationCommon,
  chalExp: number | null,
): Promise<ProduceFailure | null> {
  if (!input.burnGate) return null;
  const refused = await input.burnGate();
  if (refused) return refused;
  // The clock that ran the wait judges what the wait did to freshness.
  const now = input.nowSeconds ?? Math.floor((deps.burnRecord?.now ?? Date.now)() / 1000);
  if (input.exp <= now - PRESENTATION_CLOCK_SKEW_SECONDS) {
    return fail(400, 'the presentation window expired while the burn was being mined', 'presentation_expired');
  }
  if (chalExp !== null && now > chalExp + PRESENTATION_CLOCK_SKEW_SECONDS) {
    return fail(400, 'the signed challenge expired while the burn was being mined', 'challenge_expired');
  }
  return null;
}

/** Validate the requester-binding + window fields shared by both tiers. */
function validateCommon(input: ProducePresentationCommon): { ok: true; now: number } | ProduceFailure {
  const { principal, burnId, audience, challenge, iat, exp, jti, pop } = input;
  if (!isBurnId(burnId)) return fail(400, 'burn_id must be a 64-char hex burn identifier');
  if (typeof audience !== 'string' || audience.length === 0 || audience.length > PRESENTATION_AUDIENCE_MAX_LEN) {
    return fail(400, 'audience (requester id) is required and must be <= 512 chars');
  }
  if (
    typeof challenge !== 'string'
    || challenge.length < PRESENTATION_CHALLENGE_MIN_LEN
    || challenge.length > PRESENTATION_CHALLENGE_MAX_LEN
  ) {
    return fail(400, 'challenge must be a requester-supplied nonce of 16..512 chars');
  }
  if (typeof jti !== 'string' || jti.length === 0 || jti.length > 128) {
    return fail(400, 'jti is required (<= 128 chars)');
  }
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) return fail(400, 'iat and exp must be integer unix seconds');
  const windowSeconds = exp - iat;
  if (windowSeconds < PRESENTATION_MIN_TTL_SECONDS || windowSeconds > PRESENTATION_MAX_TTL_SECONDS) {
    return fail(400, `validity window (exp-iat) must be ${PRESENTATION_MIN_TTL_SECONDS}..${PRESENTATION_MAX_TTL_SECONDS}s`);
  }
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (iat > now + PRESENTATION_CLOCK_SKEW_SECONDS) return fail(400, 'iat is in the future');
  if (exp <= now - PRESENTATION_CLOCK_SKEW_SECONDS) return fail(400, 'presentation window already expired');
  if (!pop || typeof pop.signature !== 'string') return fail(400, 'presenter proof-of-possession (pop) is required');
  // The PoP scheme must match the principal kind, and an agent must present the
  // public key that matches its own wallet — so a client cannot substitute a key.
  if (principal.kind === 'agent') {
    if (pop.scheme !== 'ecdsa_sha256_secp256k1') return fail(400, 'agent pop.scheme must be ecdsa_sha256_secp256k1');
    if (typeof pop.pubkey !== 'string') return fail(400, 'agent pop.pubkey is required');
    // Normalize to the bare 128-hex form: strip 0x, and the 04 prefix ONLY on the
    // 130-hex form — a bare key whose high byte is 0x04 must not be shortened.
    const norm = (s: string): string => {
      const c = s.toLowerCase().replace(/^0x/, '');
      return c.length === 130 && c.startsWith('04') ? c.slice(2) : c;
    };
    if (principal.publicKeyHex && norm(pop.pubkey) !== norm(principal.publicKeyHex)) {
      return fail(403, 'pop.pubkey does not match the authenticated agent wallet');
    }
  } else if (pop.scheme !== 'eip191_secp256k1') {
    return fail(400, 'human pop.scheme must be eip191_secp256k1');
  }
  return { ok: true, now };
}

/**
 * verify a SIGNED challenge envelope the presenter supplied, before anything is consumed.
 * Returns the verified requester + deadline for a v2 presentation, `null` when no signed envelope
 * was supplied (a v1 presentation, unchanged), or a refusal. The burn is never consumed on refusal,
 * so the presenter can retry with a correct challenge.
 */
async function resolveSignedChallenge(
  deps: ServiceDeps,
  input: ProducePresentationCommon,
  predicates: readonly import('./disclosure').PredicateRequest[] | null,
  disclosures: readonly { request: CanonicalDisclosureRequest }[] | null = null,
): Promise<{ ok: true; signed: { requester: PresentationRequester; chalExp: number; minBurnAtomic: bigint } | null } | ProduceFailure> {
  const env = input.challengeEnvelope;
  if (!env) return { ok: true, signed: null };
  if (env.audience !== input.audience || env.challenge !== input.challenge) {
    return fail(400, 'challenge_envelope audience/challenge do not match the presentation', 'challenge_mismatch');
  }
  if (!isSignedChallenge(env)) return { ok: true, signed: null };
  const material = loadCommerceAttestationKeys(deps.env ?? process.env);
  const verdict = await verifyChallengeEnvelope(env, {
    fetchRequesterKeys: deps.fetchRequesterKeys ?? ((d) => fetchRequesterKeysGuarded(d)),
    provianKeys: material.ok ? material.keys : [],
    nowSeconds: input.nowSeconds,
    presenterAddress: input.principal.address,
  });
  if (verdict.status === 'expired') return fail(400, 'the signed challenge has expired', 'challenge_expired');
  if (verdict.status === 'not_addressed') return fail(403, 'the signed challenge names a different presenter', 'presenter_not_addressed');
  if (verdict.status === 'invalid') {
    return verdict.reason === 'requester_key_unreachable'
      ? fail(502, 'the requester key could not be fetched', 'requester_key_unreachable')
      : fail(400, `the challenge signature does not verify (${verdict.reason})`, 'challenge_signature_invalid');
  }
  if (verdict.status !== 'verified') return { ok: true, signed: null };
  const asked = env.predicates ?? [];
  if (predicates === null) {
    if (asked.length > 0) return fail(400, 'a pe_fact presentation cannot answer the challenge predicates', 'predicates_require_reputation_tier');
  } else if (!asked.every((a) => predicates.some((p) => predicateMatchesRequest(p, a)))) {
    return fail(400, 'the disclosure does not answer every predicate the signed challenge asks', 'challenge_predicates_missing');
  }
  // Requester-named disclosures: every request the signed challenge names must be answered — elected
  // disclosed or declined — on the reputation tier (Standing is always beside a disclosure).
  const named = env.disclosures ?? [];
  if (disclosures === null) {
    if (named.length > 0) return fail(400, 'a pe_fact presentation cannot answer the challenge disclosure requests', 'disclosures_require_reputation_tier');
  } else if (!named.every((n) => disclosures.some((d) => disclosureRequestMatches(d.request, n)))) {
    return fail(400, 'the presentation does not answer every disclosure request the signed challenge names (elect disclosed or declined for each)', 'challenge_disclosures_missing');
  }
  return { ok: true, signed: { requester: verdict.requester, chalExp: env.expiresAt as number, minBurnAtomic: challengeMinimumBurnAtomic(env) ?? 0n } };
}

/**
 * The presentation a spent burn already bought, when this request is a retry of the request it
 * answered: the same wallet, tier, audience, challenge (any challenge for the Commons talking pass)
 * and verified requester, with that original
 * presentation still unexpired. The retry receives the ORIGINAL presentation byte for byte (same
 * jti, iat, exp and signatures), so a gate's single-use check sees one presentation however often
 * it is fetched, and the presentation record is never rewritten. Anything else answers null.
 */
export function originalForRetry(
  consumption: Record<string, unknown> | undefined,
  prior: Record<string, unknown> | undefined,
  issued: Record<string, unknown> | undefined,
  walletId: string,
  burnId: string,
  payload: { readonly tier: string; readonly aud: string; readonly chal: string; readonly requester?: { readonly type: string; readonly id: string } },
  nowSeconds: number,
  /** For the Commons talking pass: whether the pass this burn bought is live now (the speech gate's rule). */
  commonsPassLive = false,
): Presentation | null {
  if (!consumption || !prior || !issued) return null;
  if (consumption.product !== 'presentation' || consumption.wallet_id !== walletId) return null;
  if (prior.wallet_id !== walletId || prior.burn_id !== burnId || prior.tier !== payload.tier || prior.audience !== payload.aud) return null;
  // The challenge must match, except for the Commons talking pass: the relay is that presentation's
  // only consumer and the pass is keyed on the burn, so the phone's fresh nonce on a retry buys nothing.
  const chal = crypto.createHash('sha256').update(payload.chal).digest('hex');
  if (payload.aud !== RAIL_COMMONS_AUDIENCE && (typeof prior.challenge_sha256 !== 'string' || prior.challenge_sha256 !== chal)) return null;
  if ((prior.requester_type ?? null) !== (payload.requester?.type ?? null) || (prior.requester_id ?? null) !== (payload.requester?.id ?? null)) return null;
  if (issued.wallet_id !== walletId || issued.burn_id !== burnId || typeof issued.presentation_json !== 'string') return null;
  // An outside audience: only while the original is unexpired (later, a fresh token would be a second
  // admission). The talking pass: while the pass it opened is live, the relay being its only consumer.
  if (typeof prior.expires_at !== 'number') return null;
  if (payload.aud === RAIL_COMMONS_AUDIENCE) {
    if (!commonsPassLive) return null;
  } else if (nowSeconds >= prior.expires_at) {
    return null;
  }
  let original: Presentation;
  try {
    original = JSON.parse(issued.presentation_json) as Presentation;
  } catch {
    return null;
  }
  const p = original?.payload as { jti?: unknown; burn_id?: unknown; exp?: unknown } | undefined;
  if (!p || p.jti !== prior.presentation_id || p.burn_id !== burnId || p.exp !== prior.expires_at || original.tier !== payload.tier) return null;
  return original;
}

/**
 * Consume the burn + write the presentation record atomically, then return the
 * built presentation. The signed artifact is built by the caller BEFORE this call;
 * if the burn is already spent nothing is emitted.
 */
const HALTED_MESSAGE = 'this agent is halted by its owner; no gate accepts it until the owner lifts the halt (the burn was not consumed)';

const haltApplies = (principal: Pick<PresenterPrincipal, 'kind'>, audience: string, challenge: string): boolean =>
  principal.kind === 'agent' && isGateAudience(audience, challenge);

async function consumeAndRecord(
  deps: ServiceDeps,
  params: {
    principal: PresenterPrincipal;
    burnId: string;
    presentation: Presentation;
    minBurnAtomic: bigint;
    /** The presentation opens the Commons talking pass: an under-floor burn gets the pass's own refusal. */
    talkingPass?: boolean;
    nowMs: number;
  },
): Promise<ProducePresentationResult> {
  const { db } = deps;
  const { principal, burnId, presentation, minBurnAtomic, nowMs } = params;
  const payload = presentation.payload;
  const burnRef = db.collection(PVT_BURN_RECORDS_COLLECTION).doc(burnId);
  const consumptionRef = db.collection(BURN_CONSUMPTIONS_COLLECTION).doc(burnId);
  const presentationRef = db.collection(COMMONS_PRESENTATIONS_COLLECTION).doc(burnId);
  const issuedRef = db.collection(PRESENTATION_ISSUED_COLLECTION).doc(burnId);
  let replay: Presentation | null = null;

  try {
    await db.runTransaction(async (txn) => {
      replay = null; // the transaction body can run more than once
      const [burnSnap, consumptionSnap, priorSnap, issuedSnap] = await Promise.all([
        txn.get(burnRef), txn.get(consumptionRef), txn.get(presentationRef), txn.get(issuedRef),
      ]);
      assertBurnRowUsable(
        burnSnap.exists ? (burnSnap.data() as Record<string, unknown>) : undefined,
        principal.walletId,
        minBurnAtomic,
      );
      // Read with the burn, so a halt that lands while this is being prepared still stops it. A retry
      // of a presentation already bought is stopped here too.
      if (haltApplies(principal, payload.aud, payload.chal) && await isHalted(db, principal.walletId, txn)) {
        throw new BurnConsumptionError(403, PRESENTER_HALTED);
      }
      if (consumptionSnap.exists) {
        // A retry of the SAME request receives the presentation this burn already bought: the first
        // answer may never have reached the presenter. Nothing is written. Any other request with a
        // spent burn is refused, so one burn still buys exactly one presentation.
        // The talking pass is answered while the pass this burn bought is live, by the speech gate's rule.
        const passLive = payload.aud === RAIL_COMMONS_AUDIENCE
          ? await talkingPassLiveForBurn(db, principal.walletId, burnId, nowMs)
          : false;
        replay = originalForRetry(
          consumptionSnap.data(),
          priorSnap.exists ? priorSnap.data() : undefined,
          issuedSnap.exists ? issuedSnap.data() : undefined,
          principal.walletId,
          burnId,
          payload,
          Math.floor(nowMs / 1000),
          passLive,
        );
        if (!replay) throw new BurnConsumptionError(409, BURN_ALREADY_CONSUMED);
        return;
      }

      txn.create(presentationRef, {
        presentation_id: payload.jti,
        tier: payload.tier,
        wallet_id: principal.walletId,
        presenter_kind: principal.kind,
        presenter_address: payload.presenter_address,
        audience: payload.aud,
        // Store a digest of the challenge, not the raw requester nonce.
        challenge_sha256: crypto.createHash('sha256').update(payload.chal).digest('hex'),
        burn_id: burnId,
        issued_at: payload.iat,
        expires_at: payload.exp,
        recorded_at: nowMs,
        // The requester the relay VERIFIED at issuance (a signed challenge), so a gate's later
        // outcome record can be tied to a presentation issued against its own domain.
        ...(payload.requester ? { requester_type: payload.requester.type, requester_id: payload.requester.id } : {}),
      } as FirebaseFirestore.DocumentData);

      txn.create(
        consumptionRef,
        buildBurnConsumptionMarker({
          burnId,
          product: 'presentation',
          walletId: principal.walletId,
          ref: payload.jti,
          nowMs,
        }) as unknown as FirebaseFirestore.DocumentData,
      );

      // The issued presentation itself, for a retry of this request until it expires.
      txn.create(issuedRef, {
        burn_id: burnId,
        wallet_id: principal.walletId,
        presentation_json: JSON.stringify(presentation),
        expires_at: payload.exp,
        expire_at: Timestamp.fromMillis(payload.aud === RAIL_COMMONS_AUDIENCE
          ? nowMs + resolveRailHandshakeConfig().windowMs + PRESENTATION_CLOCK_SKEW_SECONDS * 1000
          : payload.aud === 'provian.ai' && payload.chal.startsWith(VALIDATION_CHALLENGE_PREFIX) ? nowMs + VALIDATION_PRESENTATION_KEPT_MS
          : (payload.exp + PRESENTATION_CLOCK_SKEW_SECONDS) * 1000),
      } as FirebaseFirestore.DocumentData);
    });
    return { ok: true, presentation: replay ?? presentation };
  } catch (err) {
    if (err instanceof BurnConsumptionError) {
      if (params.talkingPass && err.message === INSUFFICIENT_BURN_AMOUNT) {
        return fail(err.status, talkingPassBelowFloorMessage(minBurnAtomic), TALKING_PASS_BELOW_FLOOR_REASON);
      }
      if (err.message === PRESENTER_HALTED) return fail(err.status, HALTED_MESSAGE, PRESENTER_HALTED);
      return fail(err.status, err.message);
    }
    throw err;
  }
}

/** Parse a `pop` object off an untrusted request body. */
function parsePop(raw: unknown): PresenterPop | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.scheme !== 'ecdsa_sha256_secp256k1' && r.scheme !== 'eip191_secp256k1') return null;
  if (typeof r.signature !== 'string' || r.signature.length === 0) return null;
  const pop: PresenterPop = { scheme: r.scheme, signature: r.signature };
  if (typeof r.pubkey === 'string') return { ...pop, pubkey: r.pubkey };
  return pop;
}

/**
 * Produce a presentation from a raw (untrusted) request body + a server-built
 * principal. The single entry point both the agent route and the human route
 * call, so the two paths are byte-for-byte the same primitive.
 */
export async function producePresentationFromRequest(deps: ServiceDeps, principal: PresenterPrincipal, body: unknown): Promise<ProducePresentationResult> {
  return preparePresentationFromRequest(deps, principal, body);
}

/** Authenticated, read-only validation using issuance's exact proof checks. Never records a burn. */
export async function preflightPresentationFromRequest(deps: ServiceDeps, principal: PresenterPrincipal, body: unknown): Promise<{ok:true} | ProduceFailure> {
  const result = await preparePresentationFromRequest(deps, principal, body, true);
  return !result.ok && result.reason === 'proof_preflight_complete' ? {ok:true} : result as ProduceFailure;
}

async function preparePresentationFromRequest(
  deps: ServiceDeps,
  principal: PresenterPrincipal,
  body: unknown,
  proofPreflight = false,
): Promise<ProducePresentationResult> {
  if (typeof body !== 'object' || body === null) return fail(400, 'a JSON request body is required');
  const b = body as Record<string, unknown>;
  if (proofPreflight && b.burn != null) return fail(400, 'preflight cannot record a burn', 'preflight_burn_forbidden');

  const tier = b.tier;
  if (tier !== 'pe_fact' && tier !== 'reputation') return fail(400, "tier must be 'pe_fact' or 'reputation'");
  const pop = parsePop(b.pop);
  if (!pop) return fail(400, 'pop { scheme, signature, pubkey? } is required');

  let challengeEnvelope: ChallengeEnvelope | undefined;
  if (b.challenge_envelope !== undefined && b.challenge_envelope !== null) {
    const parsed = parseChallengeEnvelope(b.challenge_envelope);
    if (!parsed) return fail(400, 'challenge_envelope is malformed');
    challengeEnvelope = parsed;
  }

  // pipelining: `burn: { tx_hash, amount_atomic, chain? }` names the burn by its tx instead
  // of a burn id recorded beforehand. The burn id is still `sha256(chain:tx_hash)` (the presenter
  // signed it into the binding); the relay records the burn WHILE it prepares the presentation,
  // and issues only once the burn is recorded — mined and accepted at inclusion (`burnGate`,
  // ). Its 12-block finality check follows; a burn that fails it is revoked, and this
  // presentation's relay-held state with it (`burn-finality.ts`).
  let submitted: { txHash: string; chain: string; amountAtomic: string; burnId: string } | null = null;
  if (b.burn !== undefined && b.burn !== null) {
    const raw = b.burn as Record<string, unknown>;
    const chain = raw.chain === undefined ? 'base' : raw.chain;
    if (typeof raw !== 'object' || typeof raw.tx_hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(raw.tx_hash)
      || typeof raw.amount_atomic !== 'string' || typeof chain !== 'string') {
      return fail(400, 'burn must be { tx_hash, amount_atomic, chain? }');
    }
    const burnId = burnIdFor(chain, raw.tx_hash);
    if (typeof b.burn_id === 'string' && b.burn_id !== burnId) {
      return fail(400, 'burn_id does not match the burn tx (sha256(chain:tx_hash))');
    }
    submitted = { txHash: raw.tx_hash, chain, amountAtomic: raw.amount_atomic, burnId };
  }

  let deviceStatement: DeviceStatement | undefined;
  if (b.device_statement !== undefined && b.device_statement !== null) {
    const parsed = parseDeviceStatement(b.device_statement);
    if (!parsed) return fail(400, 'device_statement is malformed', 'device_statement_malformed');
    deviceStatement = parsed;
  }
  let requestKey: Ed25519PublicJwk | undefined;
  if (b.request_key !== undefined && b.request_key !== null) {
    const rk = (b.request_key as Record<string, unknown>).jwk;
    const parsed = parseRequestKeyJwk(rk);
    if (!parsed) return fail(400, 'request_key must be { jwk: { kty: "OKP", crv: "Ed25519", x } } (public key only)', 'request_key_malformed');
    requestKey = parsed;
  }

  const common = {
    principal,
    ...(proofPreflight ? { proofPreflight: true } : {}),
    challengeEnvelope,
    ...(deviceStatement ? { deviceStatement } : {}),
    ...(requestKey ? { requestKey } : {}),
    burnId: submitted ? submitted.burnId : typeof b.burn_id === 'string' ? b.burn_id : '',
    audience: typeof b.audience === 'string' ? b.audience : '',
    challenge: typeof b.challenge === 'string' ? b.challenge : '',
    iat: typeof b.iat === 'number' ? b.iat : NaN,
    exp: typeof b.exp === 'number' ? b.exp : NaN,
    jti: typeof b.jti === 'string' ? b.jti : '',
    pop,
  };

  // Told before it burns: preflight runs this too.
  if (haltApplies(principal, common.audience, common.challenge)) {
    try {
      if (await isHalted(deps.db, principal.walletId)) return fail(403, HALTED_MESSAGE, PRESENTER_HALTED);
    } catch {
      return fail(503, 'the presenter halt state could not be read; the burn was not consumed', 'halt_state_unavailable');
    }
  }

  let produce: (gate?: () => Promise<ProduceFailure | null>) => Promise<ProducePresentationResult>;
  if (tier === 'reputation') {
    const disclosureRaw = (b.disclosure ?? {}) as Record<string, unknown>;
    const redact = Array.isArray(disclosureRaw.redact)
      ? disclosureRaw.redact.filter((x): x is string => typeof x === 'string')
      : [];
    // Predicates parse fail-closed (an unknown op / malformed set is a 400, never a no-op).
    const predicates = normalizePredicateRequests(disclosureRaw.predicates);
    if (predicates === null) return fail(400, 'disclosure.predicates is malformed (field, op gte|gt|lte|lt|eq|in, threshold | set)');
    // Share-only mode: present iff the body names `share` (an array of field names; fail-closed on any
    // other shape — a malformed share list must never fall back to reveal-everything).
    let share: string[] | undefined;
    if (disclosureRaw.share !== undefined) {
      if (!Array.isArray(disclosureRaw.share) || !disclosureRaw.share.every((x) => typeof x === 'string')) {
        return fail(400, 'disclosure.share must be an array of field names');
      }
      share = disclosureRaw.share as string[];
    }
    const directive = { redact, predicates, ...(share !== undefined ? { share } : {}) };
    // Requester-named disclosures: `[{ request, election, records?: [{ pe_id, pe_hash, pe, inclusion }] }]`.
    // Parsed fail-closed on the shared shape; the PE + proof ride beside each record identity.
    let disclosures: SuppliedDisclosureAnswer[] | undefined;
    if (b.disclosures !== undefined && b.disclosures !== null) {
      const raw = b.disclosures;
      if (!Array.isArray(raw)) return fail(400, 'disclosures must be a list of { request, election, records? }');
      const identities = parseDisclosureAnswers(raw.map((a) => {
        const r = (typeof a === 'object' && a !== null ? a : {}) as Record<string, unknown>;
        const recs = Array.isArray(r.records) ? r.records.map((x) => {
          const xr = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>;
          // Identity + a placeholder floor; the relay derives the real record from the proven PE.
          return { pe_id: xr.pe_id, pe_hash: xr.pe_hash, action_type: '-', timestamp: 0, witness: { kind: 'device' } };
        }) : r.records;
        return { request: r.request, election: r.election, ...(recs !== undefined ? { records: recs } : {}) };
      }));
      if (identities === null) return fail(400, 'disclosures is malformed ({ request, election: disclosed|declined, records?: [{ pe_id, pe_hash, pe, inclusion }] })');
      disclosures = identities.map((id, i) => {
        const r = raw[i] as Record<string, unknown>;
        const supplied = Array.isArray(r.records) ? (r.records as Record<string, unknown>[]) : [];
        return {
          request: id.request,
          election: id.election,
          ...(id.election === 'disclosed' ? { records: (id.records ?? []).map((rec) => {
            const s = supplied.find((x) => x.pe_id === rec.pe_id) ?? {};
            return { pe_id: rec.pe_id, pe_hash: rec.pe_hash, ...(s.pe !== undefined ? { pe: s.pe } : {}), ...(s.inclusion !== undefined ? { inclusion: s.inclusion } : {}) };
          }) } : {}),
        };
      });
    }
    produce = (burnGate) => produceReputationPresentation(deps, { ...common, burnGate, directive, ...(disclosures !== undefined ? { disclosures } : {}) });
  } else {
    const peFacts = Array.isArray(b.pe_facts)
      ? b.pe_facts
          .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null)
          .map((p) => ({
            pe_id: typeof p.pe_id === 'string' ? p.pe_id : '',
            envelope_hash: typeof p.envelope_hash === 'string' ? p.envelope_hash : '',
            ...(p.pe !== undefined ? { pe: p.pe } : {}),
            ...(p.inclusion !== undefined ? { inclusion: p.inclusion } : {}),
          }))
      : [];
    produce = (burnGate) => producePeFactPresentation(deps, { ...common, burnGate, peFacts });
  }

  // The read-only preflight exits at the SAME boundary after every proof and PoP check,
  // before recording/consuming a burn, reading vocabulary, signing, or persisting anything.
  if (proofPreflight) return produce(async () => fail(200, 'proof preflight complete', 'proof_preflight_complete'));
  if (!submitted) return produce();

  // The SAME recorder `burn/record` uses, holding until the burn is mined (inclusion).
  const burn = submitted;
  const recording: Promise<ProduceFailure | null> = recordFirstPartyBurn({ ...deps.burnRecord, db: deps.db }, {
    walletId: principal.walletId,
    address: principal.address,
    ownerKind: principal.kind,
    ownerId: principal.peOwnerUserId,
    txHash: burn.txHash,
    chain: burn.chain,
    amountAtomic: burn.amountAtomic,
    waitMs: BURN_RECORD_MAX_WAIT_MS,
  }).then(
    (r) => (r.ok ? null : fail(r.status, r.error, r.reason)),
    (err: unknown) => fail(503, 'the burn could not be recorded', `burn_record_error: ${err instanceof Error ? err.message : String(err)}`),
  );
  const result = await produce(() => recording);
  if (result.ok) return result;
  // A refusal (before or after the gate) is answered only once the burn's own outcome is known,
  // so a recorded burn is reported back and a retry presents it instead of burning again.
  const burnOutcome = await recording;
  return burnOutcome === null ? { ...result, burnId: burn.burnId } : result;
}

/**
 * Produce a REPUTATION-tier presentation: Provian-attested (JWS), selective
 * disclosure, requester-bound, fresh, single-use.
 */
export async function produceReputationPresentation(
  deps: ServiceDeps,
  input: ProduceReputationInput,
): Promise<ProducePresentationResult> {
  const common = validateCommon(input);
  if (common.ok !== true) return common;
  const { principal, burnId, audience, challenge, iat, exp, jti, pop } = input;

  const directive: DisclosureDirective = {
    redact: input.directive?.redact ?? [],
    predicates: input.directive?.predicates ?? [],
    ...(input.directive?.share !== undefined ? { share: input.directive.share } : {}),
  };
  const supplied = input.disclosures ?? [];
  const signedChallenge = await resolveSignedChallenge(deps, input, directive.predicates, supplied);
  if (signedChallenge.ok !== true) return signedChallenge;
  const v2 = signedChallenge.signed;

  // Requester-named disclosures: every record the presenter put forward is PROVEN (identity, hop 1,
  // ownership, hop 2 on chain) and derived from the complete PE — before the burn gate, so a refusal
  // never consumes the burn. The presenter's PoP commits to the elections and record identities only;
  // the derived facts are covered by the Provian signature and re-checked by every verifier against
  // the anchored act record.
  const answers: DisclosureAnswer[] = [];
  const disclosureProofs: PeFactProof[] = [];
  for (const a of supplied) {
    if (a.election === 'declined') { answers.push({ request: a.request, election: 'declined' }); continue; }
    const records: DisclosedRecord[] = [];
    for (const r of a.records ?? []) {
      const proven = await proveMeterFact({
        claim: { pe_id: r.pe_id, envelope_hash: r.pe_hash },
        pe: r.pe,
        inclusion: r.inclusion,
        presenterOwnerId: principal.peOwnerUserId,
        anchorContract: deps.peAnchor === undefined ? canonicalPeAnchorReadContract() : deps.peAnchor,
      });
      if (proven.status === 'refused') return fail(proven.http, `disclosure ${r.pe_id}: ${proven.reason}`, proven.reason);
      const leaf = proven.proof.leaf as { batch?: { device_id?: string } };
      const built = await buildDisclosedRecord({
        pe: r.pe as import('../meter/meter-wire').PeV2,
        peHash: proven.proof.envelope_hash,
        batchDeviceId: leaf.batch?.device_id ?? '',
        request: a.request,
        ...(deps.hardware ? { hardware: deps.hardware } : {}),
      });
      if (!built.ok) return fail(400, `disclosure ${r.pe_id}: ${built.reason}`, built.reason);
      records.push(built.record);
      disclosureProofs.push(proven.proof);
    }
    answers.push({ request: a.request, election: 'disclosed', records });
  }
  const disclosures = canonicalDisclosureAnswers(answers);

  // Bind: the presenter committed to the DISCLOSURE DIRECTIVE (not the values) and to its disclosure
  // elections + record identities, so the proof of possession is checked before the live facts are
  // read (and,, before the burn gate).
  const digest = claimsDigest({
    tier: 'reputation',
    reputation_directive: canonicalReputationDirective(directive),
    ...(disclosures.length > 0 ? { disclosures } : {}),
  });
  const binding = presentationBindingString({
    tier: 'reputation',
    presenter_address: principal.address,
    aud: audience,
    chal: challenge,
    iat,
    exp,
    jti,
    burn_id: burnId,
    claims_digest: digest,
    ...(v2 ? { requester: v2.requester, chal_exp: v2.chalExp } : {}),
    ...(input.requestKey ? { request_key_thumbprint: jwkThumbprint(input.requestKey) } : {}),
  });
  if (!verifyPresenterPop(binding, pop, principal.address)) {
    return fail(400, 'presenter proof-of-possession did not verify', 'bad_presenter_pop');
  }
  const gateFacts = await resolveGateFacts(deps, input, binding);
  if (gateFacts.ok !== true) return gateFacts;

  // the facts are read at ISSUANCE, so they are read after the burn was recorded.
  const gated = await passBurnGate(deps, input, v2 ? v2.chalExp : null);
  if (gated) return gated;

  // The disclosable set IS the live vocabulary — computed now, server-authenticated, never
  // client-supplied. `principal.standing` is no longer a source (governance_score is gone).
  // STANDING FAILS CLOSED. Every vocabulary source must be read; a source that cannot
  // be read refuses the presentation (503, burn NOT consumed — the presenter retries) instead of
  // issuing a fact that says 0 because the read failed. A 0 in a presentation is an OBSERVED zero.
  let facts: Readonly<Record<string, number>>;
  try {
    facts = deps.vocabulary
      ? await deps.vocabulary(principal)
      : await computeActorVocabulary({ db: deps.db }, {
        kind: principal.kind, walletId: principal.walletId, peOwnerUserId: principal.peOwnerUserId, address: principal.address,
      });
  } catch (err) {
    if (err instanceof VocabularyUnavailableError) {
      return fail(503, 'a vocabulary source could not be read; no presentation was issued and the burn was not consumed', 'vocabulary_source_unavailable');
    }
    throw err;
  }
  const applied = applyReputationDisclosure({ ...facts, ...gateMomentFacts(gateFacts.gate) }, directive);
  if (!applied.ok) return fail(400, applied.error);

  const signingKey = loadPresentationSigningKey(deps.env);
  if (!signingKey.ok) {
    return fail(503, 'presentation signing key is not configured', `signing_key_${signingKey.reason}`);
  }

  const payload: PresentationPayload = {
    v: v2 ? PRESENTATION_VERSION_SIGNED_CHALLENGE : PRESENTATION_VERSION,
    tier: 'reputation',
    iss: PRESENTATION_ISSUER,
    sub: principal.walletId,
    presenter_address: principal.address.toLowerCase(),
    aud: audience,
    chal: challenge,
    iat,
    exp,
    jti,
    burn_id: burnId,
    presenter_pop: pop,
    reputation: applied.disclosure,
    ...(disclosures.length > 0 ? { disclosures } : {}),
    ...(v2 ? { chal_exp: v2.chalExp, requester: normalizeRequester(v2.requester) } : {}),
    ...gateFactFields(gateFacts.gate),
  };
  const provianJws = signReputationPresentation(payload, signingKey.key);
  const presentation: Presentation = {
    tier: 'reputation',
    payload,
    provian_jws: provianJws,
    ...(disclosureProofs.length > 0 ? { disclosure_proofs: disclosureProofs } : {}),
  };

  const { minBurnAtomic, talkingPass } = await presentationMinBurnAtomic(deps.db, 'reputation', audience, v2?.minBurnAtomic);
  return consumeAndRecord(deps, {
    principal,
    burnId,
    presentation,
    minBurnAtomic,
    talkingPass,
    nowMs: (input.nowSeconds ?? Math.floor(Date.now() / 1000)) * 1000,
  });
}

/**
 * Produce a PE-FACT-tier presentation: presenter-signed, embedding the on-chain
 * anchor inclusion proof for every claimed PE (so a counterparty verifies the PEs
 * against Base directly), AND Provian-co-signed over {presenter, burn, pe_facts,
 * jti, iat, exp} so the counterparty can require proof of the two facts the chain
 * cannot show — the burn was consumed and the PEs are owned. Every claimed PE must
 * be (a) owned by the presenter and (b) already anchored on-chain.
 */
export async function producePeFactPresentation(
  deps: ServiceDeps,
  input: ProducePeFactInput,
): Promise<ProducePresentationResult> {
  const common = validateCommon(input);
  if (common.ok !== true) return common;
  const { principal, burnId, audience, challenge, iat, exp, jti, pop } = input;
  const signedChallenge = await resolveSignedChallenge(deps, input, null);
  if (signedChallenge.ok !== true) return signedChallenge;
  const v2 = signedChallenge.signed;

  // Dedupe by pe_id, keeping the caller's claimed envelope_hash for the cross-check.
  const byId = new Map<string, string>();
  const supplied = new Map<string, { pe: unknown; inclusion: unknown }>();
  for (const f of input.peFacts ?? []) {
    if (!f || typeof f.pe_id !== 'string' || f.pe_id.length === 0) return fail(400, 'each pe_fact needs a non-empty pe_id');
    if (typeof f.envelope_hash !== 'string' || f.envelope_hash.length === 0) return fail(400, 'each pe_fact needs an envelope_hash');
    byId.set(f.pe_id, f.envelope_hash.toLowerCase());
    if (f.pe !== undefined || f.inclusion !== undefined) supplied.set(f.pe_id, { pe: f.pe, inclusion: f.inclusion });
  }
  if (byId.size === 0) return fail(400, 'at least one pe_fact is required');
  if (byId.size > MAX_PE_FACT_CLAIMS) return fail(400, `at most ${MAX_PE_FACT_CLAIMS} pe_facts per presentation`);

  const claims: PeFactClaim[] = [];
  const proofs: PeFactProof[] = [];
  for (const [peId, claimedHash] of byId) {
    // PE METER: the presenter holds the PE; Provian proves it against the anchored root on Base.
    const held = supplied.get(peId);
    if (held !== undefined) {
      const proven = await proveMeterFact({
        claim: { pe_id: peId, envelope_hash: claimedHash },
        pe: held.pe,
        inclusion: held.inclusion,
        presenterOwnerId: principal.peOwnerUserId,
        anchorContract: deps.peAnchor === undefined ? canonicalPeAnchorReadContract() : deps.peAnchor,
      });
      if (proven.status === 'refused') return fail(proven.http, `pe ${peId}: ${proven.reason}`, proven.reason);
      claims.push({ pe_id: peId, envelope_hash: proven.proof.envelope_hash });
      proofs.push(proven.proof);
      continue;
    }
    // No PE supplied: the relay has nothing to prove it from. It keeps no PEs (the standing rule
    // 2026-10-03) — the pre-meter path that resolved a pe id against the relay's own record is
    // gone with that record. The presenter supplies the PE and its batch inclusion proof
    // (`GET /v1/meter/proofs`), which `proveMeterFact` checks above. Refused before the burn.
    return fail(
      410,
      `pe ${peId}: the relay keeps no PEs — supply the PE and its batch inclusion proof (GET /v1/meter/proofs)`,
      'pe_kept_by_owner',
    );
  }

  const digest = claimsDigest({ tier: 'pe_fact', pe_facts: claims });
  const binding = presentationBindingString({
    tier: 'pe_fact',
    presenter_address: principal.address,
    aud: audience,
    chal: challenge,
    iat,
    exp,
    jti,
    burn_id: burnId,
    claims_digest: digest,
    ...(v2 ? { requester: v2.requester, chal_exp: v2.chalExp } : {}),
    ...(input.requestKey ? { request_key_thumbprint: jwkThumbprint(input.requestKey) } : {}),
  });
  if (!verifyPresenterPop(binding, pop, principal.address)) {
    return fail(400, 'presenter proof-of-possession did not verify', 'bad_presenter_pop');
  }
  const gateFacts = await resolveGateFacts(deps, input, binding);
  if (gateFacts.ok !== true) return gateFacts;

  // the anchor proofs and the proof of possession above overlapped the chain wait; the
  // co-sign attests a CONSUMED burn, so nothing below runs until the burn was recorded.
  const gated = await passBurnGate(deps, input, v2 ? v2.chalExp : null);
  if (gated) return gated;

  // Provian CO-SIGNS the pe_fact. Ownership (line ~411) and, transactionally
  // below, the burn are enforced HERE — the only place they can be. The co-sign
  // carries those two facts off the server so every verifier can require them;
  // without it a self-issued pe_fact citing anyone's public anchored PEs verifies.
  // Load the SAME key the reputation tier signs with; fail closed if
  // unconfigured so an unconfigured deployment cannot emit an un-co-signed pe_fact.
  const signingKey = loadPresentationSigningKey(deps.env);
  if (!signingKey.ok) {
    return fail(503, 'presentation signing key is not configured', `signing_key_${signingKey.reason}`);
  }
  const provianJws = signPeFactCosign(
    buildPeFactCosignPayload({
      presenter_address: principal.address,
      burn_id: burnId,
      pe_facts: claims,
      jti,
      iat,
      exp,
      sub: principal.walletId,
      ...(v2 ? { requester: v2.requester, chal_exp: v2.chalExp } : {}),
      gate: gateFacts.gate,
    }),
    signingKey.key,
  );

  const payload: PresentationPayload = {
    v: v2 ? PRESENTATION_VERSION_SIGNED_CHALLENGE : PRESENTATION_VERSION,
    tier: 'pe_fact',
    // The presenter's own address is the binding subject; the Provian co-sign
    // (provian_jws) is the outer attestation, mirroring the reputation tier.
    iss: principal.address.toLowerCase(),
    sub: principal.walletId,
    presenter_address: principal.address.toLowerCase(),
    aud: audience,
    chal: challenge,
    iat,
    exp,
    jti,
    burn_id: burnId,
    presenter_pop: pop,
    pe_facts: claims,
    ...(v2 ? { chal_exp: v2.chalExp, requester: normalizeRequester(v2.requester) } : {}),
    ...gateFactFields(gateFacts.gate),
  };
  const presentation: Presentation = { tier: 'pe_fact', payload, proofs, provian_jws: provianJws };

  const { minBurnAtomic, talkingPass } = await presentationMinBurnAtomic(deps.db, 'pe_fact', audience, v2?.minBurnAtomic);
  return consumeAndRecord(deps, {
    principal,
    burnId,
    presentation,
    minBurnAtomic,
    talkingPass,
    nowMs: (input.nowSeconds ?? Math.floor(Date.now() / 1000)) * 1000,
  });
}
