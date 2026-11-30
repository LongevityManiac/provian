/**
 * Provider confirmation for GitLab and Bitbucket commit witnesses.
 *
 * THE RULE. A GitLab or Bitbucket webhook delivery is authenticated by the
 * per-install secret the registrant holds, so the delivery itself is the
 * registrant's own claim: its holder could name any commit. A push or a merge
 * from these forges therefore mints only after the relay confirms, through the
 * provider's own API, that every commit the PE names exists in the repository
 * the PE names. Until it is confirmed the PE records and does not mint (it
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
  if (response.status === 200) {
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
  const base = repoUrl(repo);
  if (base === null) return 'unavailable';
  const url = repo.provider === 'gitlab'
    ? `${base}/repository/commits/${sha}`
    : `${base}/commit/${sha}`;
  let result: CallResult;
  try {
    result = await getJson(url, authHeaders(repo.provider, token), fetchImpl);
  } catch {
    return 'unavailable';
  }
  if (result.status === 200) {
    return commitAnswerSha(repo.provider, result.body) === sha ? 'confirmed' : 'not_found';
  }
  if (result.status === 404) return 'not_found';
  if (result.status === 401 || result.status === 403) return 'access_required';
  return 'unavailable';
}

/**
 * Confirm that every `required` commit exists in the named repository; check
 * the `optional` ones too and report which exist. The repository is read first,
 * so a 404 on a commit is a definitive answer from a repository the relay can
 * read, never a private repository hiding itself.
 */
export async function confirmForgeCommits(
  repo: ForgeRepoRef,
  commits: { readonly required: readonly string[]; readonly optional?: readonly string[] },
  token: string | null,
  fetchImpl: FetchImpl = guardedFetch,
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
    && typeof r.economic_actor_id === 'string';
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
  return confirmForgeCommits(
    { provider: record.provider, installationId: record.installation_id, projectPath: record.project_path },
    { required: [record.commit_sha] },
    token,
    fetchImpl,
  );
}
