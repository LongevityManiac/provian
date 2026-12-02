/**
 * Provider confirmation for GitLab and Bitbucket commit witnesses.
 *
 * THE RULE. A GitLab or Bitbucket webhook delivery is authenticated by the
 * per-install secret the registrant holds, so the delivery itself is the
 * registrant's own claim: its holder could name any commit. A push or a merge
 * from these forges therefore mints only after the relay confirms, through the
 * provider's own API, that every commit the PE names exists in the repository
 * the PE names AND that the provider's own records attribute the work to the
 * account the PE is sealed to. The delivery body proves nothing about who wrote
 * a commit: a push mints only to the person the provider's commit record shows
 * as the commit's author, and when that author is a hosted coding agent's
 * shared vendor identity, only to the person the provider's own records show
 * pushed it. A merge mints only to the author the provider's merge-request or
 * pull-request record shows, for exactly that merge commit. The identity the
 * provider returns is resolved through the same install-scoped author mappings
 * a delivery uses; anything else is refused. Bitbucket's API records no pusher,
 * so for a Bitbucket push whose author is a shared vendor identity the pusher
 * is the person account the signed push delivery names as its actor (a
 * Bitbucket `user`; a team, app or access-token actor is no one), credited only
 * once Bitbucket's own commit record confirms the commit is in that repository
 * and names that vendor identity as its author. Until it is confirmed the PE records and does not mint (it
 * seals `pending_evidence`, the hold the pending-evidence resolver sweeps
 * hourly). A confirmation that succeeds later releases the sealed value; a
 * definitive "this commit does not exist" from a repository the relay can read
 * ends the hold for good, non-minting. Nothing else releases the hold: there is
 * no operator path, and an unreachable or unreadable repository stays held.
 *
 * WHAT IS CONFIRMED, AND HOW.
 * - GitLab (gitlab.com only, which is the only host registration accepts):
 *   `GET /api/v4/projects/:id` must answer with the registered project id and
 *   proven path, then `GET /api/v4/projects/:id/repository/commits/:sha` must
 *   answer with exactly that full SHA.
 * - Bitbucket (bitbucket.org only): `GET /2.0/repositories/{workspace}/{slug}/commit/{sha}`
 *   at the PROVEN path must answer with exactly that full SHA. When it does
 *   not, `GET /2.0/repositories/{workspace}/{slug}` (which must answer with the
 *   registered UUID and path) tells a missing commit from a private repository.
 * Authorship: GitLab's commit record gives the author's email; for a shared
 * vendor author, `GET /api/v4/projects/:id/events?action=pushed&sort=asc` gives
 * the account whose earliest push ended at that commit, which must be a person
 * in GitLab's own directory. A merged merge request is read at
 * `GET /api/v4/projects/:id/merge_requests/:iid`. Bitbucket's commit record
 * gives the author's raw identity and, when it matches an account, that
 * account; a merged pull request is read at
 * `GET /2.0/repositories/{workspace}/{slug}/pullrequests/{id}`.
 * Both commit endpoints also resolve branch names and abbreviated SHAs, so only
 * a full hexadecimal SHA is ever asked about and the answer must echo it.
 * Every call goes through the relay's guarded outbound fetch (resolve-and-check
 * against private and metadata addresses, pinned socket, redirects refused) with
 * one deadline and one byte cap per call. The hosts are constants; nothing in a
 * delivery or a registration chooses where the relay connects.
 *
 * PRIVATE REPOSITORIES. A private repository answers 401/403/404 without
 * credentials, which the relay cannot tell apart from a missing one, so the
 * answer is `access_required` and the PE stays held. The registrant gives the
 * relay read access by supplying a read-only token (GitLab: a project, group or
 * personal access token with `read_api` or `read_repository`; Bitbucket: a
 * repository access token with `repository:read`, or `username:app_password`).
 * The token is a credential: it is sealed with AES-256-GCM under a key derived
 * from the relay's existing signing secret, bound to the provider and the proven
 * path, stored only on the owner's install record (itself in the encrypted
 * private store), never logged, never returned, and replaceable or removable by
 * the owner. Revoking the install or a change of owner discards it.
 */

import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { fetchBounded } from '../net/bounded-fetch';
import { guardedFetch } from '../../mcp/core/guarded-fetch';
import {
  extractEmail,
  isHostedCommitAuthor,
  resolveAgentAuthorAttribution,
  type AuthorKeyCandidate,
} from '../agent-attribution/author-mappings';
import { gitLabAccountIsHuman } from './gitlab-human-account';
import {
  getProvenServiceInstallByProjectPath,
  installControlProven,
  type ServiceInstallDocument,
} from './service-installs';

export type ForgeConfirmProvider = 'gitlab' | 'bitbucket';

/** The forge-delivered action types that mint only after provider confirmation. */
export const PROVIDER_CONFIRMED_ACTION_TYPES: Readonly<Record<string, ForgeConfirmProvider>> = Object.freeze({
  'service:gitlab_push': 'gitlab',
  'service:gitlab_mr_merged': 'gitlab',
  'service:bitbucket_push': 'bitbucket',
  'service:bitbucket_pr_merged': 'bitbucket',
});

export function isProviderConfirmedActionType(actionType: string): boolean {
  return Object.prototype.hasOwnProperty.call(PROVIDER_CONFIRMED_ACTION_TYPES, actionType);
}

/** The repository a PE names: the registered id, and the path the registration proved. */
export interface ForgeRepoRef {
  readonly provider: ForgeConfirmProvider;
  /** GitLab: the numeric project id. Bitbucket: the repository UUID, braces stripped, lowercase. */
  readonly installationId: string;
  /** The normalized (lowercase) proven path: `group/project` or `workspace/repo`. */
  readonly projectPath: string;
}

export type ForgeConfirmation =
  /** Every required commit exists in the named repository. `optionalConfirmed` lists the optional ones that also exist. */
  | { readonly status: 'confirmed'; readonly optionalConfirmed: readonly string[] }
  /** The repository is readable and a required commit is not in it. Definitive. */
  | { readonly status: 'not_found'; readonly reason: string }
  /** The repository cannot be read with what the relay holds (private, or the token is missing or rejected). */
  | { readonly status: 'access_required'; readonly reason: string }
  /** The provider could not answer now (outage, rate limit, timeout, an answer that names another repository). */
  | { readonly status: 'unavailable'; readonly reason: string };

export type RepoProbe =
  | { readonly status: 'readable' }
  | { readonly status: 'access_required'; readonly reason: string }
  | { readonly status: 'unavailable'; readonly reason: string };

type FetchImpl = typeof fetch;

/** What the provider is asked to attribute: a pushed commit, or a merged merge request / pull request. */
export type ForgeAuthorSubject =
  /** The pushed commit's author; `receivedAtMs` places the provider's push record when the author is a vendor identity. */
  /**
   * `headChecks` bounds how many earlier pushes' heads one check may ask GitLab
   * about (default PUSH_ANCESTRY_MAX_CHECKS); a webhook asks fewer so it answers
   * promptly, and a push past its bound is held for the hourly resolver.
   */
  | {
    readonly kind: 'push';
    readonly receivedAtMs: number;
    readonly headChecks?: number;
    /**
     * Bitbucket only: the person account the signed push delivery names as its
     * actor, or null when the actor is not a person. Bitbucket's API records no
     * pusher, so a vendor-authored Bitbucket commit is credited to this account
     * once Bitbucket confirms the commit. Absent (a record held before the
     * delivery's pusher was kept): such a commit stays held.
     */
    readonly deliveredPusher?: BitbucketDeliveredPusher | null;
  }
  /** A GitLab merge request (iid) or Bitbucket pull request (id) that must be merged as exactly the confirmed commit. */
  | { readonly kind: 'merge'; readonly number: number };

/** The Bitbucket person account a signed push delivery names as its actor. */
export interface BitbucketDeliveredPusher {
  readonly account_id: string | null;
  readonly uuid: string | null;
  readonly nickname: string | null;
}

/**
 * The pusher a signed Bitbucket push delivery names: its `actor`, when that is a
 * person account (`type: 'user'`) with an account id or UUID. A team, an app or
 * an access token's bot actor is no person, and answers null.
 */
export function bitbucketDeliveredPusher(actor: unknown): BitbucketDeliveredPusher | null {
  const a = record(actor);
  if (a.type !== 'user') return null;
  // The same fields intake maps by (extractBitbucketAuthorKeyCandidates), bounded.
  const field = (v: unknown): string | null =>
    (typeof v === 'string' && v.trim().length > 0 && v.length <= 255 && !/[\u0000-\u001f]/.test(v) ? v : null);
  const pusher = { account_id: field(a.account_id), uuid: field(a.uuid), nickname: field(a.nickname) };
  return pusher.account_id === null && pusher.uuid === null ? null : pusher;
}

function isDeliveredPusher(value: unknown): value is BitbucketDeliveredPusher | null {
  if (value === null) return true;
  if (typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const ok = (x: unknown): boolean => x === null || typeof x === 'string';
  return ok(v.account_id) && ok(v.uuid) && ok(v.nickname) && (typeof v.account_id === 'string' || typeof v.uuid === 'string');
}

/**
 * The authorship half of a confirmation: what to ask the provider, and whether
 * the identity it records is the account the PE is attributed to. `accepts`
 * receives only identities read from the provider's API, never the delivery's.
 */
export interface ForgeAuthorshipCheck {
  readonly subject: ForgeAuthorSubject;
  readonly accepts: (candidates: readonly AuthorKeyCandidate[]) => Promise<boolean>;
}

/** How many pages of GitLab push events (100 each) are read to find one push. */
const PUSH_EVENT_MAX_PAGES = 10;
/** How many earlier pushes' heads one confirmation may ask GitLab about before it holds. */
const PUSH_ANCESTRY_MAX_CHECKS = 200;
/** The head checks a webhook delivery makes before it holds the push for the hourly resolver. */
export const INTAKE_PUSH_HEAD_CHECKS = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

const GITLAB_API = 'https://gitlab.com/api/v4';
const BITBUCKET_API = 'https://api.bitbucket.org/2.0';
const CALL_DEADLINE_MS = 5_000;
const CALL_MAX_BYTES = 512 * 1024;
/** A full SHA-1 (40) or SHA-256 (64) object id. Abbreviations and ref names are never asked about. */
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function isFullCommitSha(value: unknown): value is string {
  return typeof value === 'string' && FULL_SHA_RE.test(value.toLowerCase());
}

// -----------------------------------------------------------------------------
// The read token: validation and sealing
// -----------------------------------------------------------------------------

/** Printable, no whitespace, a sane length. Anything else is refused before it is stored or sent. */
export function isPlausibleReadToken(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{8,512}$/.test(value);
}

function readTokenKey(): Buffer {
  const secret = process.env.RELAY_SIGNING_KEY;
  if (!secret) throw new Error('forge_read_token_key_unavailable');
  return crypto.createHmac('sha256', secret).update('provian-forge-read-token:v1').digest();
}

function readTokenAad(provider: ForgeConfirmProvider, projectPath: string): Buffer {
  return Buffer.from(`provian-forge-read-token:v1\0${provider}\0${projectPath}`, 'utf8');
}

/** Seal a read token to one provider and proven path. */
export function sealForgeReadToken(provider: ForgeConfirmProvider, projectPath: string, token: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', readTokenKey(), iv);
  cipher.setAAD(readTokenAad(provider, projectPath));
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return `v1.${Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64')}`;
}

/** Open a sealed read token, or null when it is absent, malformed, or sealed to another path. */
export function openForgeReadToken(
  provider: ForgeConfirmProvider,
  projectPath: string,
  sealed: unknown,
): string | null {
  if (typeof sealed !== 'string' || !sealed.startsWith('v1.')) return null;
  try {
    const bytes = Buffer.from(sealed.slice(3), 'base64');
    if (bytes.length < 12 + 16 + 1) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', readTokenKey(), bytes.subarray(0, 12));
    decipher.setAAD(readTokenAad(provider, projectPath));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    const token = Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString('utf8');
    return isPlausibleReadToken(token) ? token : null;
  } catch {
    return null;
  }
}

/** The usable read token on an install, or null. Only a proven install's own path opens it. */
export function installReadToken(install: ServiceInstallDocument): string | null {
  if (install.provider !== 'gitlab' && install.provider !== 'bitbucket') return null;
  if (!installControlProven(install)) return null;
  const path = install.control_proof?.project_path;
  if (typeof path !== 'string') return null;
  return openForgeReadToken(install.provider, path, install.read_token_sealed);
}

/** Whether the relay holds a read token for this install (never the token itself). */
export function installHasReadToken(install: ServiceInstallDocument): boolean {
  return typeof install.read_token_sealed === 'string' && install.read_token_sealed.length > 0;
}

// -----------------------------------------------------------------------------
// Provider calls
// -----------------------------------------------------------------------------

function authHeaders(provider: ForgeConfirmProvider, token: string | null): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'provian-relay' };
  if (token === null) return headers;
  if (provider === 'gitlab') {
    headers['PRIVATE-TOKEN'] = token;
  } else if (token.includes(':')) {
    // `username:app_password` (or `email:api_token`) is HTTP Basic.
    headers.Authorization = `Basic ${Buffer.from(token, 'utf8').toString('base64')}`;
  } else {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

interface CallResult {
  readonly status: number;
  readonly body: unknown;
}

/** One bounded, guarded GET. Throws only for transport failures (mapped to `unavailable` by callers). */
async function getJson(url: string, headers: Record<string, string>, fetchImpl: FetchImpl): Promise<CallResult> {
  const response = await fetchBounded(url, { method: 'GET', headers }, {
    deadlineMs: CALL_DEADLINE_MS,
    maxBytes: CALL_MAX_BYTES,
    fetchImpl,
  });
  let body: unknown = null;
  // 404 bodies are read too: GitLab says why ("Merge Base Not Found" is an answer).
  if (response.status === 200 || response.status === 404) {
    try {
      body = await response.json();
    } catch {
      body = null;
    }
  }
  return { status: response.status, body };
}

function bitbucketRepoUrl(projectPath: string): string | null {
  const parts = projectPath.split('/');
  if (parts.length !== 2 || parts.some((part) => part.length === 0)) return null;
  return `${BITBUCKET_API}/repositories/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`;
}

function repoUrl(repo: ForgeRepoRef): string | null {
  if (repo.provider === 'gitlab') {
    return /^[0-9]{1,18}$/.test(repo.installationId)
      ? `${GITLAB_API}/projects/${repo.installationId}`
      : null;
  }
  return bitbucketRepoUrl(repo.projectPath);
}

function stripBraces(value: string): string {
  return value.replace(/^\{/, '').replace(/\}$/, '').toLowerCase();
}

/** Does the provider's repository answer name exactly the registered repository? */
function repoAnswerMatches(repo: ForgeRepoRef, body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false;
  const record = body as Record<string, unknown>;
  if (repo.provider === 'gitlab') {
    const id = typeof record.id === 'number' ? String(record.id) : null;
    const path = typeof record.path_with_namespace === 'string' ? record.path_with_namespace.toLowerCase() : null;
    return id === repo.installationId && path === repo.projectPath;
  }
  const uuid = typeof record.uuid === 'string' ? stripBraces(record.uuid) : null;
  const path = typeof record.full_name === 'string' ? record.full_name.toLowerCase() : null;
  return uuid === stripBraces(repo.installationId) && path === repo.projectPath;
}

function commitAnswerSha(provider: ForgeConfirmProvider, body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null;
  const value = provider === 'gitlab'
    ? (body as Record<string, unknown>).id
    : (body as Record<string, unknown>).hash;
  return typeof value === 'string' ? value.toLowerCase() : null;
}

function statusReason(prefix: string, status: number): string {
  return `${prefix}_http_${status}`;
}

/**
 * Can the relay read this repository, with this token (or none)? Used at
 * registration to tell a public repository from one that needs a read token,
 * and to check a token before it is stored.
 */
export async function probeForgeRepo(
  repo: ForgeRepoRef,
  token: string | null,
  fetchImpl: FetchImpl = guardedFetch,
): Promise<RepoProbe> {
  const url = repoUrl(repo);
  if (url === null) return { status: 'unavailable', reason: 'repository_reference_invalid' };
  let result: CallResult;
  try {
    result = await getJson(url, authHeaders(repo.provider, token), fetchImpl);
  } catch {
    return { status: 'unavailable', reason: 'repository_lookup_failed' };
  }
  if (result.status === 200) {
    return repoAnswerMatches(repo, result.body)
      ? { status: 'readable' }
      : { status: 'unavailable', reason: 'repository_identity_mismatch' };
  }
  if (result.status === 401 || result.status === 403 || result.status === 404) {
    return { status: 'access_required', reason: statusReason('repository', result.status) };
  }
  return { status: 'unavailable', reason: statusReason('repository', result.status) };
}

type CommitCheck = 'confirmed' | 'not_found' | 'access_required' | 'unavailable';

async function checkCommit(
  repo: ForgeRepoRef,
  sha: string,
  token: string | null,
  fetchImpl: FetchImpl,
): Promise<CommitCheck> {
  return (await readCommit(repo, sha, token, fetchImpl)).check;
}

async function readCommit(
  repo: ForgeRepoRef,
  sha: string,
  token: string | null,
  fetchImpl: FetchImpl,
): Promise<{ readonly check: CommitCheck; readonly body: unknown }> {
  const base = repoUrl(repo);
  if (base === null) return { check: 'unavailable', body: null };
  const url = repo.provider === 'gitlab'
    ? `${base}/repository/commits/${sha}`
    : `${base}/commit/${sha}`;
  let result: CallResult;
  try {
    result = await getJson(url, authHeaders(repo.provider, token), fetchImpl);
  } catch {
    return { check: 'unavailable', body: null };
  }
  if (result.status === 200) {
    return commitAnswerSha(repo.provider, result.body) === sha
      ? { check: 'confirmed', body: result.body }
      : { check: 'not_found', body: null };
  }
  if (result.status === 404) return { check: 'not_found', body: null };
  if (result.status === 401 || result.status === 403) return { check: 'access_required', body: null };
  return { check: 'unavailable', body: null };
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function pushIdentity(candidates: AuthorKeyCandidate[], type: AuthorKeyCandidate['type'], value: unknown): void {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) candidates.push({ type, value: String(value) });
  else if (typeof value === 'string' && value.trim().length > 0) candidates.push({ type, value: value.trim() });
}

type IdentityAnswer =
  | { readonly status: 'identified'; readonly candidates: AuthorKeyCandidate[] }
  | { readonly status: 'not_found'; readonly reason: string }
  | { readonly status: 'access_required'; readonly reason: string }
  | { readonly status: 'unavailable'; readonly reason: string };

function callAnswer(prefix: string, status: number): IdentityAnswer {
  if (status === 404) return { status: 'not_found', reason: statusReason(prefix, status) };
  if (status === 401 || status === 403) return { status: 'access_required', reason: statusReason(prefix, status) };
  return { status: 'unavailable', reason: statusReason(prefix, status) };
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Whether `head` contains `sha` in GitLab's own history: their merge base is
 * `sha` itself. Anything GitLab cannot answer (a head since removed, an outage)
 * is unknown, and the caller holds.
 */
async function gitLabHeadContains(
  base: string,
  sha: string,
  head: string,
  repo: ForgeRepoRef,
  token: string | null,
  fetchImpl: FetchImpl,
): Promise<'yes' | 'no' | 'unknown'> {
  let result: CallResult;
  try {
    result = await getJson(
      `${base}/repository/merge_base?refs[]=${sha}&refs[]=${head}`,
      authHeaders(repo.provider, token),
      fetchImpl,
    );
  } catch {
    return 'unknown';
  }
  // GitLab answers 404 "Merge Base Not Found" when the two share no history: a
  // definite no. An unknown ref (400) or any other answer is unknown.
  if (result.status === 404 && /merge base not found/i.test(String(record(result.body).message ?? ''))) return 'no';
  if (result.status !== 200) return 'unknown';
  const id = record(result.body).id;
  if (typeof id !== 'string' || !/^[0-9a-f]{40}$/i.test(id)) return 'unknown';
  return id.toLowerCase() === sha ? 'yes' : 'no';
}

/** GitLab keeps a project's events for three years; a push older than that cannot be read. */
const GITLAB_EVENT_RETENTION_MS = 3 * 365 * DAY_MS;

/**
 * The account GitLab records as having pushed `sha` first: the earliest push
 * event of the project that ended at that commit, read oldest first from the
 * commit's own creation (a push cannot come before the commit exists) through
 * the delivery's arrival, when that account is a person in GitLab's own
 * directory. A later push of the same commit (a fast-forward merge, a branch
 * created at it) never displaces the person who pushed it, however long after
 * it comes. A commit older than GitLab's event history stays held.
 */
async function gitLabPusherOf(
  repo: ForgeRepoRef,
  sha: string,
  committedAtMs: number,
  receivedAtMs: number,
  headChecks: number,
  token: string | null,
  fetchImpl: FetchImpl,
): Promise<IdentityAnswer> {
  const base = repoUrl(repo);
  if (base === null || !Number.isFinite(receivedAtMs)) return { status: 'unavailable', reason: 'push_record_reference_invalid' };
  if (!Number.isFinite(committedAtMs)) return { status: 'unavailable', reason: 'commit_date_not_recorded' };
  // `after` and `before` are exclusive dates. The window opens a day before the
  // commit was made (clock skew) and closes the day after the delivery arrived.
  const fromMs = Math.min(committedAtMs, receivedAtMs) - 2 * DAY_MS;
  if (fromMs < receivedAtMs - GITLAB_EVENT_RETENTION_MS) {
    return { status: 'unavailable', reason: 'push_history_beyond_provider_retention' };
  }
  const after = utcDay(fromMs);
  const before = utcDay(receivedAtMs + 2 * DAY_MS);
  const headsAsked = new Map<string, 'yes' | 'no' | 'unknown'>();
  for (let page = 1; page <= PUSH_EVENT_MAX_PAGES; page += 1) {
    let result: CallResult;
    try {
      result = await getJson(
        `${base}/events?action=pushed&sort=asc&after=${after}&before=${before}&per_page=100&page=${page}`,
        authHeaders(repo.provider, token),
        fetchImpl,
      );
    } catch {
      return { status: 'unavailable', reason: 'push_record_lookup_failed' };
    }
    if (result.status !== 200) return callAnswer('push_events', result.status);
    if (!Array.isArray(result.body)) return { status: 'unavailable', reason: 'push_record_unreadable' };
    for (const raw of result.body) {
      const event = record(raw);
      const pushData = record(event.push_data);
      const commitTo = pushData.commit_to;
      // A branch or tag deletion carries no head and pushed nothing.
      if (pushData.action === 'removed') continue;
      // Any other push without a readable head (GitLab records one push of many
      // refs as a single event with no head) may have carried the commit: hold.
      if (typeof commitTo !== 'string' || !/^[0-9a-f]{40}$/i.test(commitTo) || /^0+$/.test(commitTo)) {
        return { status: 'unavailable', reason: 'push_record_without_head' };
      }
      if (commitTo.toLowerCase() !== sha) {
        // GitLab records a push of several commits under its last one. The first push
        // whose head already contains the commit is the push that put it on GitLab, so
        // a later push that ends exactly at the commit never displaces it.
        const head = commitTo.toLowerCase();
        let contains = headsAsked.get(head);
        if (contains === undefined) {
          if (headsAsked.size >= headChecks) return { status: 'unavailable', reason: 'push_record_search_bounded' };
          contains = await gitLabHeadContains(base, sha, head, repo, token, fetchImpl);
          headsAsked.set(head, contains);
        }
        if (contains === 'unknown') return { status: 'unavailable', reason: 'push_ancestry_unreadable' };
        if (contains === 'no') continue;
      }
      const id = event.author_id;
      const username = typeof event.author_username === 'string' ? event.author_username : record(event.author).username;
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0
        || typeof username !== 'string' || !/^[a-z0-9_.-]{1,255}$/i.test(username)) {
        return { status: 'not_found', reason: 'pusher_not_identified' };
      }
      let human: boolean;
      try {
        human = await gitLabAccountIsHuman({ id, username }, fetchImpl);
      } catch {
        return { status: 'unavailable', reason: 'pusher_account_lookup_failed' };
      }
      if (!human) return { status: 'not_found', reason: 'pusher_not_a_person' };
      const candidates: AuthorKeyCandidate[] = [];
      pushIdentity(candidates, 'account_id', id);
      pushIdentity(candidates, 'username', username);
      return { status: 'identified', candidates };
    }
    if (result.body.length < 100) return { status: 'not_found', reason: 'push_not_in_provider_record' };
  }
  return { status: 'unavailable', reason: 'push_record_search_bounded' };
}

/** The identity the provider records for the subject, read only from its API. */
async function providerIdentity(
  repo: ForgeRepoRef,
  sha: string,
  subject: ForgeAuthorSubject,
  token: string | null,
  fetchImpl: FetchImpl,
): Promise<IdentityAnswer> {
  const base = repoUrl(repo);
  if (base === null) return { status: 'unavailable', reason: 'repository_reference_invalid' };
  if (subject.kind === 'merge') {
    if (!Number.isSafeInteger(subject.number) || subject.number <= 0) {
      return { status: 'not_found', reason: 'merge_number_invalid' };
    }
    const url = repo.provider === 'gitlab'
      ? `${base}/merge_requests/${subject.number}`
      : `${base}/pullrequests/${subject.number}`;
    let result: CallResult;
    try {
      result = await getJson(url, authHeaders(repo.provider, token), fetchImpl);
    } catch {
      return { status: 'unavailable', reason: 'merge_lookup_failed' };
    }
    if (result.status !== 200) return callAnswer('merge', result.status);
    const body = record(result.body);
    const candidates: AuthorKeyCandidate[] = [];
    if (repo.provider === 'gitlab') {
      const merged = body.state === 'merged'
        && typeof body.merge_commit_sha === 'string' && body.merge_commit_sha.toLowerCase() === sha;
      if (!merged) return { status: 'not_found', reason: 'merge_request_not_merged_as_this_commit' };
      const author = record(body.author);
      pushIdentity(candidates, 'account_id', author.id);
      pushIdentity(candidates, 'username', author.username);
    } else {
      // Bitbucket reports a merge commit by a hash prefix of at least 12 characters.
      const hash = record(body.merge_commit).hash;
      const merged = body.state === 'MERGED' && typeof hash === 'string'
        && /^[0-9a-f]{12,64}$/i.test(hash) && sha.startsWith(hash.toLowerCase());
      if (!merged) return { status: 'not_found', reason: 'pull_request_not_merged_as_this_commit' };
      const author = record(body.author);
      pushIdentity(candidates, 'account_id', author.account_id);
      pushIdentity(candidates, 'account_id', author.uuid);
      pushIdentity(candidates, 'username', author.nickname);
    }
    return candidates.length > 0
      ? { status: 'identified', candidates }
      : { status: 'not_found', reason: 'merge_author_not_recorded' };
  }

  const commit = await readCommit(repo, sha, token, fetchImpl);
  if (commit.check === 'not_found') return { status: 'not_found', reason: 'commit_not_in_repository' };
  if (commit.check === 'access_required') return { status: 'access_required', reason: 'commit_read_refused' };
  if (commit.check === 'unavailable') return { status: 'unavailable', reason: 'commit_lookup_failed' };
  const body = record(commit.body);
  const candidates: AuthorKeyCandidate[] = [];
  if (repo.provider === 'gitlab') {
    const email = typeof body.author_email === 'string' ? body.author_email : null;
    if (email === null) return { status: 'not_found', reason: 'commit_author_not_recorded' };
    if (isHostedCommitAuthor(email)) {
      const committedAtMs = typeof body.committed_date === 'string' ? Date.parse(body.committed_date) : Number.NaN;
      const headChecks = Math.min(PUSH_ANCESTRY_MAX_CHECKS, Math.max(0, Math.floor(subject.headChecks ?? PUSH_ANCESTRY_MAX_CHECKS)));
      return gitLabPusherOf(repo, sha, committedAtMs, subject.receivedAtMs, headChecks, token, fetchImpl);
    }
    pushIdentity(candidates, 'email', email);
  } else {
    const author = record(body.author);
    const raw = typeof author.raw === 'string' ? author.raw : null;
    const email = raw === null ? null : extractEmail(raw);
    // Bitbucket records no pusher for a push. A vendor-authored commit Bitbucket
    // has just confirmed is credited to the person account the signed push
    // delivery names as its actor; an actor that is not a person is no one.
    if (isHostedCommitAuthor(email)) {
      if (subject.kind !== 'push' || subject.deliveredPusher === undefined) {
        return { status: 'unavailable', reason: 'delivered_pusher_not_recorded' };
      }
      const pusher = subject.deliveredPusher;
      if (pusher === null) return { status: 'not_found', reason: 'pusher_not_a_person' };
      pushIdentity(candidates, 'account_id', pusher.account_id);
      pushIdentity(candidates, 'account_id', pusher.uuid);
      pushIdentity(candidates, 'username', pusher.nickname);
      return candidates.length > 0
        ? { status: 'identified', candidates }
        : { status: 'not_found', reason: 'pusher_not_identified' };
    }
    const account = record(author.user);
    pushIdentity(candidates, 'account_id', account.account_id);
    pushIdentity(candidates, 'account_id', account.uuid);
    pushIdentity(candidates, 'username', account.nickname);
    pushIdentity(candidates, 'email', email);
  }
  return candidates.length > 0
    ? { status: 'identified', candidates }
    : { status: 'not_found', reason: 'commit_author_not_recorded' };
}

/** Does the provider's own record attribute `sha` (or the merge) to the account the check expects? */
async function confirmAuthorship(
  repo: ForgeRepoRef,
  sha: string,
  check: ForgeAuthorshipCheck,
  token: string | null,
  fetchImpl: FetchImpl,
): Promise<ForgeConfirmation> {
  const identity = await providerIdentity(repo, sha, check.subject, token, fetchImpl);
  if (identity.status !== 'identified') return identity;
  let accepted: boolean;
  try {
    accepted = await check.accepts(identity.candidates);
  } catch {
    return { status: 'unavailable', reason: 'author_mapping_lookup_failed' };
  }
  return accepted
    ? { status: 'confirmed', optionalConfirmed: [] }
    : { status: 'not_found', reason: 'provider_author_not_attributed' };
}

/**
 * Confirm that every `required` commit exists in the named repository; check
 * the `optional` ones too and report which exist. The repository is read first,
 * so a 404 on a commit is a definitive answer from a repository the relay can
 * read, never a private repository hiding itself.
 */
export async function confirmForgeCommits(
  repo: ForgeRepoRef,
  commits: {
    readonly required: readonly string[];
    readonly optional?: readonly string[];
    /** Whose work the provider records for the first required commit. Always checked, after existence. */
    readonly author: ForgeAuthorshipCheck;
  },
  token: string | null,
  fetchImpl: FetchImpl = guardedFetch,
): Promise<ForgeConfirmation> {
  const existence = await confirmCommitsExist(repo, commits, token, fetchImpl);
  if (existence.status !== 'confirmed') return existence;
  const authorship = await confirmAuthorship(repo, commits.required[0].toLowerCase(), commits.author, token, fetchImpl);
  return authorship.status === 'confirmed' ? existence : authorship;
}

async function confirmCommitsExist(
  repo: ForgeRepoRef,
  commits: { readonly required: readonly string[]; readonly optional?: readonly string[] },
  token: string | null,
  fetchImpl: FetchImpl,
): Promise<ForgeConfirmation> {
  if (commits.required.length === 0) return { status: 'not_found', reason: 'no_commit_named' };
  const required = commits.required.map((sha) => sha.toLowerCase());
  if (!required.every((sha) => FULL_SHA_RE.test(sha))) {
    return { status: 'not_found', reason: 'commit_sha_not_a_full_object_id' };
  }
  // Bitbucket addresses a repository by its PROVEN path, so a commit read at
  // that path answers for that repository by itself: ask about the commit first
  // and read the repository only to tell a missing commit from a private
  // repository. (Bitbucket's unauthenticated allowance is small.) GitLab
  // addresses a project by the id the registrant NAMED, which only the project
  // read binds to the proven path, so GitLab always reads the project first.
  if (repo.provider === 'bitbucket' && required.length === 1 && (commits.optional ?? []).length === 0) {
    const first = await checkCommit(repo, required[0], token, fetchImpl);
    if (first === 'confirmed') return { status: 'confirmed', optionalConfirmed: [] };
    if (first === 'unavailable') return { status: 'unavailable', reason: 'commit_lookup_failed' };
  }
  const probe = await probeForgeRepo(repo, token, fetchImpl);
  if (probe.status === 'access_required') return { status: 'access_required', reason: probe.reason };
  if (probe.status === 'unavailable') return { status: 'unavailable', reason: probe.reason };

  for (const sha of required) {
    const check = await checkCommit(repo, sha, token, fetchImpl);
    if (check === 'not_found') return { status: 'not_found', reason: 'commit_not_in_repository' };
    if (check === 'access_required') return { status: 'access_required', reason: 'commit_read_refused' };
    if (check === 'unavailable') return { status: 'unavailable', reason: 'commit_lookup_failed' };
  }
  const optionalConfirmed: string[] = [];
  for (const raw of commits.optional ?? []) {
    const sha = raw.toLowerCase();
    if (!FULL_SHA_RE.test(sha) || required.includes(sha)) continue;
    if (await checkCommit(repo, sha, token, fetchImpl) === 'confirmed') optionalConfirmed.push(sha);
  }
  return { status: 'confirmed', optionalConfirmed };
}

// -----------------------------------------------------------------------------
// The held PE's confirmation record
// -----------------------------------------------------------------------------

/**
 * One document per UNCONFIRMED delivery something depends on, written by the
 * webhook receiver: the repository and commit the delivery names, whose install
 * it came through, and whose PEs its confirmation would corroborate.
 * - A held PE's record is keyed by the PE id; the pending-evidence resolver reads
 *   it to know what to ask the provider, and on confirmation emits the signal.
 * - A delivery that recorded no PE (no mapped author) but whose commit other PEs
 *   carry gets a corroboration-only record (`pe_id: null`); the corroboration
 *   sweep asks the provider and emits the signal on confirmation.
 * Only relay code writes it; nothing a registrant sends can.
 */
export const FORGE_COMMIT_CONFIRMATIONS_COLLECTION = 'forge_commit_confirmations_v1';

export interface ForgeCommitConfirmationRecord {
  readonly schema_version: 'forge-commit-confirmation/v1';
  /** The held PE, or null for a corroboration-only record. */
  readonly pe_id: string | null;
  readonly action_type: string;
  readonly provider: ForgeConfirmProvider;
  readonly installation_id: string;
  readonly project_path: string;
  /** Exactly the string sealed as the PE's commit and canonical event. */
  readonly commit_sha: string;
  /** The wallet whose install delivered it. */
  readonly install_user_id: string;
  /** The economic actor the PE was sealed to (`pe_history.userId`). */
  readonly economic_actor_id: string;
  /** Why it was held at intake: `access_required`, `unavailable`, or `not_found`. */
  readonly held_reason: string;
  readonly created_at_ms: number;
  /** The delivery that named the commit (the corroboration evidence reference). */
  readonly delivery_id: string;
  /** Whose PEs a confirmation corroborates (the agent the delivery attributes the commit to). */
  readonly corroboration_owner_id: string;
  /** `pending` until the provider answers; `emitted` once the signal went out; `refuted` if the commit is absent. */
  readonly corroboration_state: 'pending' | 'emitted' | 'refuted';
  /**
   * The corroboration sweep's selector: `corroboration_only_pending` on a
   * corroboration-only record still awaiting the provider; `signal_pending` on
   * any record whose commit was confirmed and whose signal has not gone out yet.
   */
  readonly sweep_state: 'corroboration_only_pending' | 'signal_pending' | null;
  /**
   * When the corroboration sweep next asks the provider about a corroboration-only
   * record (set on a pending one only, null otherwise). The sweep reads the records
   * due now, oldest-due first, and moves a record's next check later on every answer
   * that is not final, so every pending record is reached.
   */
  readonly corroboration_check_due_at_ms: number | null;
  /** How many checks of a corroboration-only record the provider has not answered finally. */
  readonly corroboration_check_attempts?: number;
  /**
   * Set by the forge commit promoter when a held act took the commit's slot over
   * from `took_over_pe_id` but its release has not landed yet.
   */
  readonly took_over_pe_id?: string;
  readonly took_over_received_at_ms?: number;
  /**
   * A merge's merge-request iid (GitLab) or pull-request id (Bitbucket): the
   * provider record whose author the confirmation checks. Absent on a push.
   */
  readonly merge_number?: number;
  /**
   * A Bitbucket push only: the person account the signed delivery named as its
   * actor (null when the actor was not a person). Absent on a record written
   * before deliveries kept it; a vendor-authored commit on such a record stays held.
   */
  readonly delivered_pusher?: BitbucketDeliveredPusher | null;
}

/** The merge action types: their authorship is the provider's merge-request / pull-request record. */
const MERGE_ACTION_TYPES = new Set(['service:gitlab_mr_merged', 'service:bitbucket_pr_merged']);

export function isForgeMergeActionType(actionType: string): boolean {
  return MERGE_ACTION_TYPES.has(actionType);
}

/** The document id of a corroboration-only record: one per (repository, commit, owner). */
export function corroborationOnlyRecordId(
  provider: ForgeConfirmProvider, installationId: string, commitSha: string, ownerId: string,
): string {
  return `corr_${provider}_${crypto.createHash('sha256')
    .update(`${installationId}\0${commitSha.toLowerCase()}\0${ownerId}`, 'utf8').digest('hex')}`;
}

export async function recordForgeCommitConfirmation(
  db: Firestore,
  record: ForgeCommitConfirmationRecord,
): Promise<void> {
  const id = record.pe_id ?? corroborationOnlyRecordId(
    record.provider, record.installation_id, record.commit_sha, record.corroboration_owner_id,
  );
  await db.collection(FORGE_COMMIT_CONFIRMATIONS_COLLECTION).doc(id).set({ ...record });
}

export function isConfirmationRecord(value: unknown, peId: string | null): value is ForgeCommitConfirmationRecord {
  if (value === null || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return r.schema_version === 'forge-commit-confirmation/v1'
    && r.pe_id === peId
    && typeof r.delivery_id === 'string'
    && typeof r.corroboration_owner_id === 'string'
    && typeof r.action_type === 'string'
    && (r.provider === 'gitlab' || r.provider === 'bitbucket')
    && PROVIDER_CONFIRMED_ACTION_TYPES[r.action_type] === r.provider
    && typeof r.installation_id === 'string'
    && typeof r.project_path === 'string'
    && typeof r.commit_sha === 'string'
    && typeof r.install_user_id === 'string'
    && typeof r.economic_actor_id === 'string'
    && (r.merge_number === undefined || (typeof r.merge_number === 'number' && Number.isSafeInteger(r.merge_number)))
    && (r.delivered_pusher === undefined || (r.provider === 'bitbucket' && isDeliveredPusher(r.delivered_pusher)));
}

/**
 * The authorship check a delivery's attribution implies: the identity the
 * provider records must resolve, through the install-scoped author mappings, to
 * the same economic actor the delivery was attributed to (a mapped agent, or
 * the install's owner when no mapping matches).
 */
export function attributedAuthorshipCheck(
  db: Firestore,
  params: {
    readonly provider: ForgeConfirmProvider;
    /** The install's forge-account scope (its proven path). */
    readonly forgeAccountId: string;
    readonly sourceOwnerWalletId: string;
    /** The economic actor the PE is (or would be) sealed to. */
    readonly expectedActorId: string;
    readonly subject: ForgeAuthorSubject;
  },
): ForgeAuthorshipCheck {
  return {
    subject: params.subject,
    accepts: async (candidates) => {
      const resolved = await resolveAgentAuthorAttribution(db, {
        provider: params.provider,
        forgeAccountId: params.forgeAccountId,
        sourceOwnerWalletId: params.sourceOwnerWalletId,
        candidates: [...candidates],
      });
      return (resolved?.agentId ?? params.sourceOwnerWalletId) === params.expectedActorId;
    },
  };
}

export async function readForgeCommitConfirmation(
  db: Firestore,
  peId: string,
): Promise<ForgeCommitConfirmationRecord | null> {
  const snap = await db.collection(FORGE_COMMIT_CONFIRMATIONS_COLLECTION).doc(peId).get();
  if (!snap.exists) return null;
  const data: unknown = snap.data();
  return isConfirmationRecord(data, peId) ? data : null;
}

/**
 * Ask the provider about a held PE's commit now. The read token is the one on
 * the install that delivered it, when that install still holds the same
 * proven path for the same wallet and project; otherwise the relay asks
 * without one (enough for a public repository).
 */
export async function confirmHeldForgeCommit(
  db: Firestore,
  record: ForgeCommitConfirmationRecord,
  fetchImpl: FetchImpl = guardedFetch,
): Promise<ForgeConfirmation> {
  const install = await getProvenServiceInstallByProjectPath(db, record.provider, record.project_path);
  const token = install !== null
    && install.user_id === record.install_user_id
    && install.installation_id === record.installation_id
    && install.revoked_at === null
    ? installReadToken(install)
    : null;
  const merge = isForgeMergeActionType(record.action_type);
  // A merge held before its record carried the merge's number cannot be
  // attributed by the provider: it stays held, never minted.
  if (merge && typeof record.merge_number !== 'number') {
    return { status: 'unavailable', reason: 'merge_number_not_recorded' };
  }
  const subject: ForgeAuthorSubject = merge
    ? { kind: 'merge', number: record.merge_number as number }
    : {
      kind: 'push',
      receivedAtMs: record.created_at_ms,
      ...(record.delivered_pusher !== undefined ? { deliveredPusher: record.delivered_pusher } : {}),
    };
  return confirmForgeCommits(
    { provider: record.provider, installationId: record.installation_id, projectPath: record.project_path },
    {
      required: [record.commit_sha],
      author: attributedAuthorshipCheck(db, {
        provider: record.provider,
        forgeAccountId: record.project_path,
        sourceOwnerWalletId: record.install_user_id,
        expectedActorId: record.economic_actor_id,
        subject,
      }),
    },
    token,
    fetchImpl,
  );
}
