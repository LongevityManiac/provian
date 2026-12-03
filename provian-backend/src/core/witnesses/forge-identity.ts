/**
 * Proving a GitLab or Bitbucket identity: the forge itself says whose account a
 * credential belongs to.
 *
 * THE RULE. A git identity (an account, its login, an email address) maps only
 * to a wallet that proved it. The wallet hands the relay its own forge
 * credential once; the relay asks the forge who that credential belongs to and
 * which email addresses the forge has confirmed for the account, records that
 * answer against the wallet, and forgets the credential. Nothing the wallet
 * says about itself is recorded: only the forge's answer. A bot, project or
 * workspace account is no person and proves nothing; an email the forge has not
 * confirmed proves nothing.
 *
 * Confirmed addresses are kept only as the hash a commit author's email
 * normalizes to, so the proof matches a commit without storing the address.
 *
 * - GitLab (gitlab.com): `GET /api/v4/user` (the account, its primary email,
 *   which GitLab confirms before an account can use it, and its commit email
 *   when that is the primary or a confirmed one) and `GET /api/v4/user/emails`
 *   (secondary addresses, kept only with `confirmed_at`). The account must also
 *   be a person in GitLab's own directory. A personal access token with
 *   `read_user` (or `read_api`) is enough.
 * - Bitbucket (bitbucket.org): `GET /2.0/user` (a `user` account: account id,
 *   UUID, nickname) and `GET /2.0/user/emails` (kept only with `is_confirmed`).
 *   An API token or app password with account read access is enough.
 *
 * GitHub identities are proven through the GitHub sign-in link
 * (github-identity-link.ts), which reads `GET /user` the same way.
 *
 * Every call goes through the relay's guarded outbound fetch with one deadline
 * and one byte cap; the hosts are constants.
 */

import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { fetchBounded } from '../net/bounded-fetch';
import { guardedFetch } from '../../mcp/core/guarded-fetch';
import {
  FORGE_IDENTITY_LINKS_COLLECTION,
  extractEmail,
  normalizeAuthorKey,
  provenEmailHash,
} from '../agent-attribution/author-mappings';
import { gitLabAccountIsHuman } from './gitlab-human-account';
import { isPlausibleReadToken } from './forge-commit-confirmation';

export type ForgeIdentityProvider = 'gitlab' | 'bitbucket';

export interface ForgeIdentity {
  readonly provider: ForgeIdentityProvider;
  /** GitLab: the numeric user id. Bitbucket: the Atlassian account id. */
  readonly account_id: string;
  /** Bitbucket only: the account UUID (braces kept, lowercase), the other id its commits carry. */
  readonly uuid: string | null;
  /** GitLab username / Bitbucket nickname. */
  readonly username: string | null;
  /** Lowercased addresses the forge has confirmed for this account. */
  readonly verified_emails: readonly string[];
}

export interface ForgeIdentityLinkDocument extends Omit<ForgeIdentity, 'verified_emails'> {
  readonly schema_version: 'forge-identity-link/v1';
  /** The confirmed addresses, kept only as their author-key hashes (never the address). */
  readonly verified_email_hashes: readonly string[];
  readonly wallet_id: string;
  readonly verified_by: 'forge_user_token';
  readonly verified_at: number;
  readonly revoked_at: number | null;
}

export type ForgeIdentityResult =
  | { readonly ok: true; readonly identity: ForgeIdentity }
  | { readonly ok: false; readonly status: 400 | 403 | 503; readonly error: string };

type FetchImpl = typeof fetch;

const GITLAB_API = 'https://gitlab.com/api/v4';
const BITBUCKET_API = 'https://api.bitbucket.org/2.0';
const CALL_DEADLINE_MS = 5_000;
const CALL_MAX_BYTES = 256 * 1024;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function headersFor(provider: ForgeIdentityProvider, token: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'provian-relay' };
  if (provider === 'gitlab') headers['PRIVATE-TOKEN'] = token;
  else if (token.includes(':')) headers.Authorization = `Basic ${Buffer.from(token, 'utf8').toString('base64')}`;
  else headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function getJson(url: string, headers: Record<string, string>, fetchImpl: FetchImpl): Promise<{ status: number; body: unknown }> {
  const response = await fetchBounded(url, { method: 'GET', headers }, {
    deadlineMs: CALL_DEADLINE_MS, maxBytes: CALL_MAX_BYTES, fetchImpl,
  });
  let body: unknown = null;
  if (response.status === 200) {
    try { body = await response.json(); } catch { body = null; }
  }
  return { status: response.status, body };
}

function emailOf(value: unknown): string | null {
  return typeof value === 'string' ? extractEmail(value) : null;
}

async function readGitLabIdentity(token: string, fetchImpl: FetchImpl): Promise<ForgeIdentityResult> {
  const headers = headersFor('gitlab', token);
  const user = await getJson(`${GITLAB_API}/user`, headers, fetchImpl);
  if (user.status === 401 || user.status === 403) return { ok: false, status: 403, error: 'forge_credential_refused' };
  if (user.status !== 200) return { ok: false, status: 503, error: 'forge_identity_unavailable' };
  const body = record(user.body);
  const id = body.id;
  const username = body.username;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0
    || typeof username !== 'string' || !/^[a-z0-9_.-]{1,255}$/i.test(username)) {
    return { ok: false, status: 503, error: 'forge_identity_unreadable' };
  }
  // A project, group or service-account token answers as a bot user: no person.
  if (body.bot === true || (typeof body.state === 'string' && body.state !== 'active')) {
    return { ok: false, status: 403, error: 'forge_account_not_a_person' };
  }
  let human: boolean;
  try {
    human = await gitLabAccountIsHuman({ id, username }, fetchImpl);
  } catch {
    return { ok: false, status: 503, error: 'forge_identity_unavailable' };
  }
  if (!human) return { ok: false, status: 403, error: 'forge_account_not_a_person' };

  const confirmed = new Set<string>();
  // The primary address: GitLab confirms it before the account can sign in with it.
  const primary = emailOf(body.email);
  if (primary) confirmed.add(primary);
  const emails = await getJson(`${GITLAB_API}/user/emails`, headers, fetchImpl);
  if (emails.status === 200 && Array.isArray(emails.body)) {
    for (const row of emails.body) {
      const r = record(row);
      const email = emailOf(r.email);
      if (email && typeof r.confirmed_at === 'string' && r.confirmed_at.length > 0) confirmed.add(email);
    }
  }
  // The commit email is kept only when it is one of the confirmed addresses (or
  // GitLab's own private commit address for this account).
  const commitEmail = emailOf(body.commit_email);
  if (commitEmail && commitEmail === `${id}-${username.toLowerCase()}@users.noreply.gitlab.com`) confirmed.add(commitEmail);
  return {
    ok: true,
    identity: {
      provider: 'gitlab', account_id: String(id), uuid: null, username: username.toLowerCase(),
      verified_emails: [...confirmed].sort(),
    },
  };
}

async function readBitbucketIdentity(token: string, fetchImpl: FetchImpl): Promise<ForgeIdentityResult> {
  const headers = headersFor('bitbucket', token);
  const user = await getJson(`${BITBUCKET_API}/user`, headers, fetchImpl);
  if (user.status === 401 || user.status === 403) return { ok: false, status: 403, error: 'forge_credential_refused' };
  if (user.status !== 200) return { ok: false, status: 503, error: 'forge_identity_unavailable' };
  const body = record(user.body);
  if (body.type !== 'user') return { ok: false, status: 403, error: 'forge_account_not_a_person' };
  const accountId = typeof body.account_id === 'string' && body.account_id.trim().length > 0 ? body.account_id.trim() : null;
  const uuid = typeof body.uuid === 'string' && /^\{[0-9a-f-]{36}\}$/i.test(body.uuid) ? body.uuid.toLowerCase() : null;
  if (accountId === null) return { ok: false, status: 503, error: 'forge_identity_unreadable' };
  const nickname = typeof body.nickname === 'string' && /^[a-z0-9_.-]{1,200}$/i.test(body.nickname)
    ? body.nickname.toLowerCase() : null;
  const confirmed = new Set<string>();
  const emails = await getJson(`${BITBUCKET_API}/user/emails?pagelen=100`, headers, fetchImpl);
  if (emails.status === 200) {
    const values = record(emails.body).values;
    if (Array.isArray(values)) {
      for (const row of values) {
        const r = record(row);
        const email = emailOf(r.email);
        if (email && r.is_confirmed === true) confirmed.add(email);
      }
    }
  }
  return {
    ok: true,
    identity: {
      provider: 'bitbucket', account_id: accountId.toLowerCase(), uuid, username: nickname,
      verified_emails: [...confirmed].sort(),
    },
  };
}

/** Ask the forge whose account `token` belongs to. The token is used for these calls only. */
export async function readForgeIdentity(
  provider: ForgeIdentityProvider,
  token: unknown,
  fetchImpl: FetchImpl = guardedFetch,
): Promise<ForgeIdentityResult> {
  if (!isPlausibleReadToken(token)) return { ok: false, status: 400, error: 'invalid_forge_credential' };
  try {
    return provider === 'gitlab'
      ? await readGitLabIdentity(token, fetchImpl)
      : await readBitbucketIdentity(token, fetchImpl);
  } catch {
    return { ok: false, status: 503, error: 'forge_identity_unavailable' };
  }
}

/** The link document id: one per (provider, forge account, wallet). */
export function forgeIdentityLinkId(provider: ForgeIdentityProvider, accountId: string, walletId: string): string {
  return `${provider}_${crypto.createHash('sha256').update(`${provider}\0${accountId}\0${walletId}`, 'utf8').digest('hex').slice(0, 40)}`;
}

/**
 * Prove `walletId`'s forge identity with its own credential and record the
 * forge's answer. The credential is never stored or logged. Proving again
 * replaces the recorded answer (an email the forge no longer confirms drops out).
 */
export async function proveForgeIdentity(
  db: Firestore,
  params: {
    readonly provider: ForgeIdentityProvider;
    readonly walletId: string;
    readonly token: unknown;
    readonly nowMs?: number;
    readonly fetchImpl?: FetchImpl;
  },
): Promise<ForgeIdentityResult> {
  if (!params.walletId) return { ok: false, status: 403, error: 'wallet_owner_required' };
  const read = await readForgeIdentity(params.provider, params.token, params.fetchImpl ?? guardedFetch);
  if (!read.ok) return read;
  // Store exactly the keys the attribution path normalizes, so a proof is
  // matched the way a commit's author is.
  const identity = read.identity;
  const username = identity.username === null ? null
    : normalizeAuthorKey({ type: 'username', value: identity.username })?.value ?? null;
  const emails = identity.verified_emails
    .map((email) => normalizeAuthorKey({ type: 'email', value: email })?.value ?? null)
    .filter((email): email is string => email !== null);
  const doc: ForgeIdentityLinkDocument = {
    schema_version: 'forge-identity-link/v1',
    provider: identity.provider,
    account_id: identity.account_id,
    uuid: identity.uuid,
    username,
    verified_email_hashes: emails.map(provenEmailHash).filter((hash): hash is string => hash !== null),
    wallet_id: params.walletId,
    verified_by: 'forge_user_token',
    verified_at: params.nowMs ?? Date.now(),
    revoked_at: null,
  };
  await db.collection(FORGE_IDENTITY_LINKS_COLLECTION)
    .doc(forgeIdentityLinkId(identity.provider, identity.account_id, params.walletId))
    .set({ ...doc });
  return { ok: true, identity: { ...identity, username, verified_emails: emails } };
}

/** Withdraw the wallet's proof of one forge account. The wallet's own call only. */
export async function revokeForgeIdentity(
  db: Firestore,
  params: { readonly provider: ForgeIdentityProvider; readonly walletId: string; readonly accountId: string; readonly nowMs?: number },
): Promise<boolean> {
  const ref = db.collection(FORGE_IDENTITY_LINKS_COLLECTION)
    .doc(forgeIdentityLinkId(params.provider, params.accountId.toLowerCase(), params.walletId));
  const snap = await ref.get();
  if (!snap.exists) return false;
  const data = (snap.data() ?? {}) as Record<string, unknown>;
  if (data.wallet_id !== params.walletId) return false;
  if (data.revoked_at === null) await ref.update({ revoked_at: params.nowMs ?? Date.now() });
  return true;
}
