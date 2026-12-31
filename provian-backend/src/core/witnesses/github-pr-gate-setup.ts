/**
 * How a maintainer turns the PR gate on, off, or sets its burn. The person signs in with GitHub's own
 * device sign-in, and GitHub is asked at every step whether that account maintains the repository.
 * Neither installing the App nor its browser callback proves anything here, and no Provian wallet is needed.
 */
import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { Timestamp } from 'firebase-admin/firestore';
import { resolvePresentationFloorAtomic } from '../commons/burn-consumption';
import { gitHubIdentityRevokedSince, redeemGitHubDeviceCode, requestGitHubDeviceCode, type GitHubAccount,
  type GitHubDeviceCode, type GitHubIdentityDeps } from './github-identity-link';
import { isOwnPrGateRepository, prGateKey, type PrGateInstallation, type PrGateRepository, type PrGateSetupApi } from './github-pr-api';
import { parsePrGateBurn, PR_GATE_MAX_BURN_ATOMIC, PR_GATE_MAX_LISTED_BOTS, PR_GATE_MAX_REVIEWERS, readPrGateConfig,
  savePrGateConfig, type PrGateAccount, type PrGateConfig } from './github-pr-gate-config';
import { pvtText } from './github-pr-gate-copy';
import { PrGateError, readGitHubAccess } from './github-pr-gate';

export const GITHUB_MAINTAINER_SESSIONS_COLLECTION = 'github_maintainer_sessions_v1';
export const MAINTAINER_SESSION_MS = 3_600_000;
export const PR_GATE_INSTALL_URL = 'https://github.com/apps/provian-git-witness/installations/new';
const SESSION_RE = /^[a-f0-9]{64}$/;
/** Lower case. Not every bot's login ends in `[bot]`: GitHub's own coding agent opens pull requests as `Copilot`. */
const BOT_RE = /^[a-z0-9_-]{1,100}(?:\[bot\])?$/;
const LOGIN_RE = /^[A-Za-z0-9_-]{1,39}$/;

export interface PrGateSetupDeps extends GitHubIdentityDeps {
  db: Firestore; api: PrGateSetupApi;
  /** Refuses an account that has asked about too many repositories. Each question spends the App's own GitHub allowance. */
  lookupAllowed: (githubId: string) => Promise<void>;
}
interface MaintainerSession extends Partial<GitHubDeviceCode> {
  status: 'pending' | 'approved'; expires_at: number; github_id?: string; github_login?: string; verified_at?: number;
}
/** Only a hash of the session is stored; the browser or script that started it holds the session itself. */
const sessionRef = (db: Firestore, session: string) => db.collection(GITHUB_MAINTAINER_SESSIONS_COLLECTION)
  .doc(crypto.createHash('sha256').update(session).digest('hex'));

export async function startMaintainerSignIn(deps: PrGateSetupDeps): Promise<Record<string, unknown>> {
  const { session: device, shown } = await requestGitHubDeviceCode(deps);
  const session = crypto.randomBytes(32).toString('hex');
  await sessionRef(deps.db, session).create({ status: 'pending', ...device, expire_at: Timestamp.fromMillis(device.expires_at) });
  return { session, ...shown };
}

async function readSession(deps: PrGateSetupDeps, session: string): Promise<MaintainerSession> {
  const row = SESSION_RE.test(session) ? (await sessionRef(deps.db, session).get()).data() as MaintainerSession | undefined : undefined;
  if (!row || row.expires_at <= (deps.now?.() ?? Date.now())) throw new PrGateError(401, 'github_sign_in_required');
  return row;
}

/** Moves a sign-in forward once the person approves it on GitHub. */
export async function checkMaintainerSignIn(deps: PrGateSetupDeps, session: string): Promise<Record<string, unknown>> {
  const row = await readSession(deps, session);
  const now = deps.now?.() ?? Date.now();
  if (row.status === 'approved') return { status: 'approved', github_login: row.github_login, expires_at: row.expires_at };
  const ref = sessionRef(deps.db, session);
  const turn = await deps.db.runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data() as MaintainerSession | undefined;
    if (current?.status !== 'pending' || current.code === undefined || current.interval === undefined || Number(current.next_poll) > now) return null;
    tx.update(ref, { next_poll: now + Math.max(30, current.interval) * 1000 });
    return { code: current.code, interval: current.interval };
  });
  if (!turn) return { status: 'pending' };
  const result = await redeemGitHubDeviceCode(deps, turn);
  if (result.status === 'waiting') {
    await ref.update({ next_poll: now + result.interval * 1000, interval: result.interval });
    return { status: 'pending' };
  }
  const expiresAt = now + MAINTAINER_SESSION_MS;
  await ref.set({ status: 'approved', github_id: result.account.id, github_login: result.account.login, verified_at: now,
    expires_at: expiresAt, expire_at: Timestamp.fromMillis(expiresAt) });
  return { status: 'approved', github_login: result.account.login, expires_at: expiresAt };
}

async function signedInAccount(deps: PrGateSetupDeps, session: string): Promise<GitHubAccount> {
  const row = await readSession(deps, session);
  if (row.status !== 'approved' || !row.github_id || !row.github_login || await gitHubIdentityRevokedSince(deps, row.github_id, row.verified_at ?? 0)) {
    throw new PrGateError(401, 'github_sign_in_required');
  }
  return { id: row.github_id, login: row.github_login };
}

/** The repository, once GitHub has said the App is on it and this account maintains it. One answer for every refusal, so it reveals nothing. */
async function maintained(deps: PrGateSetupDeps, account: GitHubAccount, owner: string, name: string): Promise<{ key: PrGateRepository; repo: PrGateInstallation }> {
  await deps.lookupAllowed(account.id);
  const repo = await deps.api.installation(owner, name);
  const key = repo ? prGateKey(repo.repoId) : null;
  const refused = new PrGateError(404, 'app_not_installed_or_not_a_maintainer');
  if (!repo || key === null) throw refused;
  if (isOwnPrGateRepository(key)) throw new PrGateError(409, 'gate_is_fixed_here');
  const access = await readGitHubAccess(deps.api, key, account.login);
  if (!access || access.account.id !== account.id || !access.maintain) throw refused;
  if (repo.private) throw new PrGateError(409, 'private_repository');
  return { key, repo };
}

async function described(deps: PrGateSetupDeps, repo: PrGateInstallation, config: PrGateConfig | null): Promise<Record<string, unknown>> {
  const floor = await resolvePresentationFloorAtomic(deps.db, 'reputation');
  return {
    repository: repo.fullName, repository_id: repo.repoId, enabled: config?.enabled === true && config.owner_id === repo.ownerId,
    burn_pvt: config ? pvtText(BigInt(config.burn_atomic)) : null, exempt_bots: config?.exempt_bots ?? [],
    reviewers: config?.reviewers.map((r) => r.login) ?? [], set_by: config?.set_by.login ?? null, updated_at: config?.updated_at ?? null,
    minimum_burn_pvt: pvtText(floor), maximum_burn_pvt: pvtText(PR_GATE_MAX_BURN_ATOMIC),
  };
}

export async function readGateSetup(deps: PrGateSetupDeps, session: string, owner: string, name: string): Promise<Record<string, unknown>> {
  const { repo } = await maintained(deps, await signedInAccount(deps, session), owner, name);
  return described(deps, repo, await readPrGateConfig(deps.db, repo.repoId));
}

function strings(value: unknown, most: number): string[] | null {
  return Array.isArray(value) && value.length <= most && value.every((v): v is string => typeof v === 'string') ? [...new Set(value)] : null;
}

/** Turns the gate on or off and sets its burn. A field left out keeps its value. */
export async function changeGateSetup(deps: PrGateSetupDeps, session: string, owner: string, name: string, change: Record<string, unknown>): Promise<Record<string, unknown>> {
  const account = await signedInAccount(deps, session);
  if (typeof change.enabled !== 'boolean') throw new PrGateError(400, 'enabled_must_be_true_or_false');
  const { key, repo } = await maintained(deps, account, owner, name);
  const existing = await readPrGateConfig(deps.db, repo.repoId);
  // What a former owner chose does not carry over to the next one.
  const prior = existing?.owner_id === repo.ownerId ? existing : null;
  if (!change.enabled && !prior) return described(deps, repo, null);
  const floor = await resolvePresentationFloorAtomic(deps.db, 'reputation');
  const burnAtomic = change.burn_pvt === undefined && prior ? BigInt(prior.burn_atomic) : parsePrGateBurn(change.burn_pvt, floor);
  if (burnAtomic === null) throw new PrGateError(400, 'burn_pvt_out_of_range');
  const bots = change.exempt_bots === undefined ? prior?.exempt_bots ?? [] : strings(change.exempt_bots, PR_GATE_MAX_LISTED_BOTS)?.map((b) => b.toLowerCase());
  if (!bots || !bots.every((b) => BOT_RE.test(b))) throw new PrGateError(400, 'exempt_bots_invalid');
  let reviewers: PrGateAccount[] = prior?.reviewers ?? [account];
  if (change.reviewers !== undefined) {
    const logins = strings(change.reviewers, PR_GATE_MAX_REVIEWERS);
    if (!logins || !logins.every((l) => LOGIN_RE.test(l))) throw new PrGateError(400, 'reviewers_invalid');
    reviewers = [];
    for (const login of logins) {
      const access = await readGitHubAccess(deps.api, key, login);
      if (!access?.write) throw new PrGateError(400, 'reviewer_needs_write_access');
      reviewers.push(access.account);
    }
  }
  const saved = await savePrGateConfig(deps.db, repo, { enabled: change.enabled, burnAtomic, exemptBots: bots, reviewers }, account, deps.now?.() ?? Date.now());
  return described(deps, repo, saved);
}
