/**
 * Request-bound presentations over HTTP — RFC 9421 HTTP Message Signatures with Ed25519, tagged
 * `web-bot-auth`, and `signedFetch`, which answers a gate's challenge in one retry.
 *
 * Every request is signed by the agent's request key (request-key.ts):
 *
 *   Signature-Input: sig1=("@method" "@authority" "@path" "@query" "content-digest" "provian-presentation");
 *                    created=…;expires=…;nonce="…";keyid="<thumbprint>";alg="ed25519";tag="web-bot-auth"
 *   Signature:       sig1=:<base64 Ed25519 signature>:
 *
 * Covered: `@method`, `@authority`, `@path` always; `@query` when the URL has one; `content-digest`
 * (RFC 9530 sha-256, added when absent) when there is a body; `provian-presentation` when that header
 * is sent; `signature-agent` when that header is sent. `expires - created` is 60 seconds; the nonce
 * is 32 random bytes; `keyid` is the key's RFC 7638 thumbprint.
 *
 * `signedFetch` sends the agent's name as `User-Agent` and first reads the site's robots.txt
 * (robots.ts). A page a rule for that name disallows is never requested. Against a gate:
 *   1. Send the request signed.
 *   2. `401` with `WWW-Authenticate: Provian challenge="…"` / `Provian-Challenge` → verify the signed
 *      challenge before anything is burned, present with this request key bound (and the device
 *      statement the present flow attaches), then retry once with `Provian-Presentation: <token>`
 *      and `Provian-Request-Key: <base64url JWK>`, both signed.
 *   3. `402` whose x402 body carries `extensions["provian-presentation"].challenge` → present as
 *      above AND pay (the agent's x402 signer, `PAYMENT-SIGNATURE`) in the same retry. A plain 402
 *      (no challenge) is paid alone when a payer is configured.
 *   4. After the gate opens a window, later requests carry only the signature.
 */
import { createHash, randomBytes, sign as edSign, verify as edVerify, createPublicKey } from 'crypto';
import { guardedFetch, guardedFetcher } from './guarded-fetch';
import { compactPresentationToken } from './presentation-verify';
import type { HostResolver } from './egress-guard';
import { ProvianError } from './errors';
import {
  isRefusedVerdict,
  isSignedChallenge,
  parseChallengeEnvelope,
  verifyChallengeEnvelope,
  ChallengeRefusedError,
  type ChallengeEnvelope,
  type ChallengeVerdict,
  type FetchRequesterKeys,
} from './challenge';
import { jwkThumbprint, type Ed25519PublicJwk, type RequestKey } from './request-key';
import { readRobots, refuseDisallowed, requireAgentName, type RobotsRule } from './robots';
import { agentNameFor, agentNameOf } from './web-bot-auth';
import {
  buildPaymentHeader,
  decodePaymentRequired,
  selectCompatibleRequirement,
  signX402Payment,
  type PaymentRequired,
  type X402Wallet,
} from './x402-signer';

export const WEB_BOT_AUTH_TAG = 'web-bot-auth';
export const PRESENTATION_HEADER = 'provian-presentation';
export const REQUEST_KEY_HEADER = 'provian-request-key';
export const PROVIAN_CHALLENGE_HEADER = 'provian-challenge';
export const PRESENTATION_EXTENSION_KEY = 'provian-presentation';
export const SIGNATURE_WINDOW_SECONDS = 60;
/** How long one signedFetch keeps a site's robots.txt. */
const ROBOTS_KEPT_SECONDS = 600;

/** The parts of a request a signature covers. */
export interface SignableRequest {
  readonly method: string;
  /** Host and port as addressed, e.g. `gate.example.com`. */
  readonly authority: string;
  /** Absolute path, e.g. `/resource`. */
  readonly path: string;
  /** Raw query without `?`; empty or absent when none. */
  readonly query?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | string;
}

function bodyBytes(body: Uint8Array | string | undefined): Buffer {
  if (body === undefined) return Buffer.alloc(0);
  return typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body);
}

function header(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v.replace(/\r?\n[ \t]+/g, ' ').trim();
  return undefined;
}

function normalizedAuthority(authority: string): string {
  return authority.trim().toLowerCase().replace(/:443$/, '').replace(/:80$/, '');
}

/** RFC 9530 `Content-Digest` (sha-256). */
export function contentDigest(body: Uint8Array | string): string {
  return `sha-256=:${createHash('sha256').update(bodyBytes(body)).digest('base64')}:`;
}

/** The components a gate requires for this request, in signing order. */
export function requiredComponents(req: SignableRequest): string[] {
  const out = ['@method', '@authority', '@path'];
  if (req.query) out.push('@query');
  if (bodyBytes(req.body).length > 0) out.push('content-digest');
  if (header(req.headers, PRESENTATION_HEADER) !== undefined) out.push(PRESENTATION_HEADER);
  if (header(req.headers, 'signature-agent') !== undefined) out.push('signature-agent');
  return out;
}

function componentValue(req: SignableRequest, name: string): string {
  switch (name) {
    case '@method': return req.method.toUpperCase();
    case '@authority': return normalizedAuthority(req.authority);
    case '@path': return req.path === '' ? '/' : req.path;
    case '@query': return `?${req.query ?? ''}`;
    default: {
      const v = header(req.headers, name);
      if (v === undefined) throw new Error(`cannot cover ${name}: the request does not carry it`);
      return v;
    }
  }
}

export interface SignatureParams {
  readonly components: readonly string[];
  readonly created: number;
  readonly expires: number;
  readonly nonce: string;
  readonly keyid: string;
}

/** The `@signature-params` inner list (RFC 8941 serialization). */
export function serializeSignatureParams(p: SignatureParams): string {
  const quote = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return `(${p.components.map(quote).join(' ')});created=${p.created};expires=${p.expires};nonce=${quote(p.nonce)};keyid=${quote(p.keyid)};alg="ed25519";tag="${WEB_BOT_AUTH_TAG}"`;
}

/** The RFC 9421 signature base. */
export function signatureBase(req: SignableRequest, p: SignatureParams): string {
  const lines = p.components.map((c) => `"${c}": ${componentValue(req, c)}`);
  lines.push(`"@signature-params": ${serializeSignatureParams(p)}`);
  return lines.join('\n');
}

/**
 * Sign a request with the request key. Returns the headers to send: the given ones (lower-cased) plus
 * `content-digest` (when there is a body and none is set), `signature-input` and `signature`.
 */
export function signRequest(
  req: SignableRequest,
  key: Pick<RequestKey, 'privateKey' | 'thumbprint'>,
  opts: { created?: number; nonce?: string; label?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
  const body = bodyBytes(req.body);
  if (body.length > 0 && headers['content-digest'] === undefined) headers['content-digest'] = contentDigest(body);
  const withDigest: SignableRequest = { ...req, headers };
  const created = opts.created ?? Math.floor(Date.now() / 1000);
  const params: SignatureParams = {
    components: requiredComponents(withDigest),
    created,
    expires: created + SIGNATURE_WINDOW_SECONDS,
    nonce: opts.nonce ?? randomBytes(32).toString('base64url'),
    keyid: key.thumbprint,
  };
  const sig = edSign(null, Buffer.from(signatureBase(withDigest, params), 'utf8'), key.privateKey);
  const label = opts.label ?? 'sig1';
  headers['signature-input'] = `${label}=${serializeSignatureParams(params)}`;
  headers.signature = `${label}=:${sig.toString('base64')}:`;
  return headers;
}

/** Verify a signature this module produced (tests and local tooling; gates run their own verifier). */
export function verifySignedRequest(req: SignableRequest, jwk: Ed25519PublicJwk): boolean {
  const input = header(req.headers, 'signature-input');
  const sigHeader = header(req.headers, 'signature');
  if (!input || !sigHeader) return false;
  const m = /^([a-z][a-z0-9_-]*)=\(([^)]*)\);created=(\d+);expires=(\d+);nonce="([^"]*)";keyid="([^"]*)";alg="ed25519";tag="web-bot-auth"$/.exec(input);
  const s = /^([a-z][a-z0-9_-]*)=:([A-Za-z0-9+/=]+):$/.exec(sigHeader);
  if (!m || !s || m[1] !== s[1]) return false;
  if (m[6] !== jwkThumbprint(jwk)) return false;
  const components = m[2].length === 0 ? [] : m[2].split(' ').map((c) => c.replace(/^"|"$/g, ''));
  for (const c of requiredComponents(req)) if (!components.includes(c)) return false;
  const body = bodyBytes(req.body);
  if (body.length > 0 && header(req.headers, 'content-digest') !== contentDigest(body)) return false;
  try {
    const base = signatureBase(req, { components, created: Number(m[3]), expires: Number(m[4]), nonce: m[5], keyid: m[6] });
    return edVerify(null, Buffer.from(base, 'utf8'), createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, format: 'jwk' }), Buffer.from(s[2], 'base64'));
  } catch {
    return false;
  }
}

/** The challenge a 401/402 carries: `Provian-Challenge`, else `WWW-Authenticate: Provian challenge="…"`,
 *  else an x402 body's `extensions["provian-presentation"].challenge`. Null when none. */
export function challengeFromResponse(res: Response, paymentRequired: PaymentRequired | null): ChallengeEnvelope | null {
  const decode = (v: string): ChallengeEnvelope | null => {
    try { return parseChallengeEnvelope(JSON.parse(Buffer.from(v.trim(), 'base64url').toString('utf8'))); } catch { return null; }
  };
  const direct = res.headers.get(PROVIAN_CHALLENGE_HEADER);
  if (direct) return decode(direct);
  const www = res.headers.get('www-authenticate');
  if (www) {
    const m = /(?:^|,)\s*Provian\s+(?:[^,]*?\s)?challenge="([A-Za-z0-9_-]+)"/.exec(www);
    if (m) return decode(m[1]);
  }
  const ext = (paymentRequired as { extensions?: Record<string, unknown> } | null)?.extensions?.[PRESENTATION_EXTENSION_KEY];
  if (ext && typeof ext === 'object') return parseChallengeEnvelope((ext as { challenge?: unknown }).challenge);
  return null;
}

/** Produce a presentation token for a verified challenge, with `requestKey` bound. */
export type PresentForChallenge = (
  envelope: ChallengeEnvelope,
  ctx: { readonly requestKey: RequestKey; readonly verdict: ChallengeVerdict },
) => Promise<{ readonly token: string }>;

export interface SignedFetchOptions {
  /** The agent's request key (request-key.ts `loadOrCreateRequestKey`). */
  readonly requestKey: RequestKey;
  /** The published directory to name in `Signature-Agent` (web-bot-auth.ts `signatureAgentFor`). Absent: none is named. */
  readonly signatureAgent?: string | null;
  /**
   * The agent's name, sent as `User-Agent` and looked for in robots.txt. Default: the name of the
   * provian.ai hostname in `signatureAgent`, else of the wallet the request key was loaded for (web-bot-auth.ts
   * `agentNameFor`). Without either it is required.
   */
  readonly agentName?: string;
  /** Answer a challenge (burn + present with the request key bound). Absent: a challenge is returned as is. */
  readonly present?: PresentForChallenge;
  /** Pay an x402 402 with the agent's own key, never above `maxAmountAtomic` (USDC atomic units). */
  readonly pay?: { readonly wallet: X402Wallet; readonly maxAmountAtomic: bigint | string };
  /** The presenter address (a signed challenge naming another presenter is refused). */
  readonly presenterAddress?: string;
  /** Requester key sources for verifying a challenge before anything is burned. */
  readonly fetchRequesterKeys?: FetchRequesterKeys;
  readonly relayUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly resolveHost?: HostResolver;
  readonly nowSeconds?: () => number;
}

async function readRequest(input: string | URL | Request, init?: RequestInit): Promise<{ url: URL; method: string; headers: Record<string, string>; body?: Uint8Array }> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const headers: Record<string, string> = {};
  if (input instanceof Request) input.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  if (init?.headers) new Headers(init.headers).forEach((v, k) => { headers[k.toLowerCase()] = v; });
  let body: Uint8Array | undefined;
  const raw = init?.body !== undefined ? init.body : input instanceof Request && input.body ? new Uint8Array(await input.clone().arrayBuffer()) : undefined;
  if (raw !== undefined && raw !== null) {
    if (typeof raw === 'string') body = Buffer.from(raw, 'utf8');
    else if (raw instanceof Uint8Array) body = raw;
    else if (raw instanceof ArrayBuffer) body = new Uint8Array(raw);
    else throw new ProvianError('signedFetch signs a string or byte body only (the body is covered by Content-Digest)', 'SIGNED_FETCH_BODY_UNSUPPORTED');
  }
  return { url, method, headers, ...(body && body.length > 0 ? { body } : {}) };
}

/**
 * A fetch that names the agent, follows the robots.txt rules written for that name
 * ({@link RobotsDisallowedError}), signs every request with the agent's request key and answers a gate's Provian
 * challenge (and an x402 payment demand) in one retry. Every request leaves through the SDK egress
 * guard. A signed challenge that does not verify, has expired or names another presenter is refused
 * before anything is burned ({@link ChallengeRefusedError}).
 */
export function createSignedFetch(opts: SignedFetchOptions): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  const base = guardedFetcher(opts.fetchFn, opts.resolveHost);
  const now = opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const { owner } = opts.requestKey;
  const directoryHost = /^"https:\/\/([a-z0-9-]+\.provian\.ai)"$/.exec(opts.signatureAgent ?? '')?.[1];
  const name = opts.agentName ?? (directoryHost !== undefined ? agentNameOf(directoryHost) : owner !== undefined ? agentNameFor(owner.walletId, owner) : undefined);
  if (name === undefined) throw new ProvianError('pass agentName: every signed request names the agent that sends it', 'AGENT_NAME_REQUIRED');
  requireAgentName(name);
  interface Outgoing { url: URL; method: string; headers: Record<string, string>; body?: Uint8Array }
  // The name goes last: a header the caller passes can't change who is asking.
  const sign = (r: Outgoing, extra: Record<string, string>): Record<string, string> => signRequest({
    method: r.method, authority: r.url.host, path: r.url.pathname, query: r.url.search.replace(/^\?/, ''),
    headers: { ...r.headers, ...(opts.signatureAgent ? { 'signature-agent': opts.signatureAgent } : {}), ...extra, 'user-agent': name }, ...(r.body ? { body: r.body } : {}),
  }, opts.requestKey, { created: now() });
  const send = (r: Outgoing, extra: Record<string, string>): Promise<Response> =>
    base(r.url.toString(), { method: r.method, headers: sign(r, extra), ...(r.body ? { body: r.body } : {}), redirect: 'manual' });
  // Signed too, so a site that turns unknown bots away still shows this one its rules.
  const robots = new Map<string, { rules: RobotsRule[]; until: number }>();
  const rulesOf = async (origin: string): Promise<RobotsRule[]> => {
    const kept = robots.get(origin);
    if (kept !== undefined && kept.until > now()) return kept.rules;
    const rules = await readRobots(origin, name, (url, signal) => guardedFetch(url.toString(), { headers: sign({ url, method: 'GET', headers: {} }, {}), signal },
      { fetchFn: opts.fetchFn, resolveHost: opts.resolveHost, returnRedirects: true }));
    if (robots.size >= 1_000) robots.clear();
    robots.set(origin, { rules, until: now() + ROBOTS_KEPT_SECONDS });
    return rules;
  };

  return async (input, init) => {
    const req = await readRequest(input, init);
    refuseDisallowed(req.url, name, await rulesOf(req.url.origin));
    const first = await send(req, {});
    if (first.status !== 401 && first.status !== 402) return first;

    let paymentRequired: PaymentRequired | null = null;
    if (first.status === 402) {
      try { paymentRequired = await decodePaymentRequired(first); } catch { paymentRequired = null; }
    }
    const envelope = challengeFromResponse(first, paymentRequired);
    const extra: Record<string, string> = {};
    // A 402 is answered only when it can be paid in the same retry: never burn for a demand this
    // fetch cannot meet.
    if (first.status === 402 && (!opts.pay || !paymentRequired)) return first;

    // The payment is signed (and its ceiling checked) BEFORE any burn: a demand above the ceiling
    // or on an unsupported network refuses here with nothing spent. It moves money only when sent.
    if (first.status === 402 && opts.pay && paymentRequired) {
      let requirement;
      try { requirement = selectCompatibleRequirement(paymentRequired); } catch (err) {
        throw new ProvianError((err as Error).message, 'X402_NO_COMPATIBLE_OPTION');
      }
      const signedPayment = await signX402Payment({
        privateKeyHex: opts.pay.wallet.privateKeyHex,
        fromAddress: opts.pay.wallet.address,
        requirement,
        maxAmountAtomic: typeof opts.pay.maxAmountAtomic === 'bigint' ? opts.pay.maxAmountAtomic : BigInt(opts.pay.maxAmountAtomic),
      });
      extra['payment-signature'] = buildPaymentHeader(signedPayment, requirement);
    }

    if (envelope) {
      if (!opts.present) return first;
      // Verify before anything is burned: a signed challenge that fails is refused here.
      const verdict = await verifyChallengeEnvelope(envelope, {
        ...(opts.fetchRequesterKeys ? { fetchRequesterKeys: opts.fetchRequesterKeys } : {}),
        ...(opts.relayUrl ? { relayUrl: opts.relayUrl } : {}),
        ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
        ...(opts.resolveHost ? { resolveHost: opts.resolveHost } : {}),
        ...(opts.presenterAddress ? { presenterAddress: opts.presenterAddress } : {}),
        nowSeconds: now(),
      });
      if (isRefusedVerdict(verdict)) throw new ChallengeRefusedError(verdict);
      if (
        verdict.status !== 'verified' ||
        verdict.requester.type !== 'domain' ||
        verdict.requester.id.toLowerCase() !== req.url.hostname.toLowerCase() ||
        envelope.audience.toLowerCase() !== req.url.hostname.toLowerCase() ||
        !isSignedChallenge(envelope)
      ) {
        throw new ChallengeRefusedError({ status: 'invalid', reason: 'bad_requester', envelope });
      }
      const { token } = await opts.present(envelope, { requestKey: opts.requestKey, verdict });
      // The compact token: a request header must stay well inside common header limits.
      extra[PRESENTATION_HEADER] = compactPresentationToken(token);
      extra[REQUEST_KEY_HEADER] = Buffer.from(JSON.stringify(opts.requestKey.publicJwk), 'utf8').toString('base64url');
    }

    if (Object.keys(extra).length === 0) return first;
    return send(req, extra);
  };
}

/** One signed request (see {@link createSignedFetch}). */
export function signedFetch(input: string | URL | Request, init: RequestInit | undefined, opts: SignedFetchOptions): Promise<Response> {
  return createSignedFetch(opts)(input, init);
}
