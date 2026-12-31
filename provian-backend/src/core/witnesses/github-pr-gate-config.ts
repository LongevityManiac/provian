/**
 * The PR gate on repositories Provian does not own. One row per repository, keyed by GitHub's
 * numeric id. A row exists only because a maintainer turned the gate on; installing the App
 * writes nothing here. Names are for display and lookup and never decide anything.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { BURN_FLOOR_MAX_ATOMIC } from '../commons/burn-consumption';
import { GitHubPrApi, isOwnPrGateRepository, objectOf, prGateKey, prGateRepoId, PR_GATE_REPOSITORIES, type PrGateInstallation,
  type PrGateRepository } from './github-pr-api';

export const PR_GATE_CONFIGS_COLLECTION = 'github_pr_gate_repositories_v1';
/** The most a maintainer may ask for: the same ceiling every scheduled burn floor has. */
export const PR_GATE_MAX_BURN_ATOMIC = BURN_FLOOR_MAX_ATOMIC;
export const PR_GATE_MAX_LISTED_BOTS = 20;
export const PR_GATE_MAX_REVIEWERS = 5;

export interface PrGateAccount { id: string; login: string }
export interface PrGateConfig {
  repo_id: number;
  full_name: string;
  /** Lower-case `owner/name` for lookup; null once another repository has taken the name. */
  name_key: string | null;
  owner_id: number;
  private: boolean;
  /** When GitHub said what `full_name` and `private` hold; an older answer never replaces a newer one. */
  facts_at: number;
  /** Null once the App is uninstalled, the repository is removed from it, or it changed owner. */
  installation_id: number | null;
  enabled: boolean;
  /** Pull requests opened before this are left alone. */
  enabled_at: number;
  burn_atomic: string;
  /** Bot logins, lower case, whose pull requests need no burn. */
  exempt_bots: string[];
  /** Whose review is asked for once a burn clears. */
  reviewers: PrGateAccount[];
  set_by: PrGateAccount;
  updated_at: number;
  off_reason: 'maintainer' | 'app_removed' | 'transferred' | null;
  /** Present only while the gate is on, so the daily sweep reads the repositories it has waited longest to check. */
  sweep_after: number | null;
  /** Present only while a burn here may still be waiting on finality or a reopen. The longest waiting is looked at first. */
  due_after: number | null;
}
export interface PrGateChoice { enabled: boolean; burnAtomic: bigint; exemptBots: string[]; reviewers: PrGateAccount[] }

const row = (db: Firestore, repoId: number) => db.collection(PR_GATE_CONFIGS_COLLECTION).doc(String(repoId));

export async function readPrGateConfig(db: Firestore, repoId: number): Promise<PrGateConfig | null> {
  const data = (await row(db, repoId).get()).data() as PrGateConfig | undefined;
  return data && data.repo_id === repoId ? data : null;
}

/** The installation a gate's App calls go through; null when the gate has none. */
async function prGateInstallationOf(db: Firestore, repoId: number): Promise<number | null> {
  return (await readPrGateConfig(db, repoId))?.installation_id ?? null;
}

/** The one gated repository last seen under this name. The caller confirms the name with GitHub. */
export async function findPrGateByName(db: Firestore, fullName: string): Promise<PrGateRepository | null> {
  const own = (Object.keys(PR_GATE_REPOSITORIES) as Array<keyof typeof PR_GATE_REPOSITORIES>)
    .find((key) => PR_GATE_REPOSITORIES[key].name.toLowerCase() === fullName.toLowerCase());
  if (own) return own;
  const found = await db.collection(PR_GATE_CONFIGS_COLLECTION).where('name_key', '==', fullName.toLowerCase()).limit(2).get();
  return found.docs.length === 1 ? prGateKey((found.docs[0].data() as PrGateConfig).repo_id) : null;
}

/** `25` or `22.5`, at most two decimals, from the reputation floor to the ceiling. Null when it is not one. */
export function parsePrGateBurn(value: unknown, floorAtomic: bigint): bigint | null {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,2})(?:\.[0-9]{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const atomic = BigInt(whole + fraction.padEnd(18, '0'));
  return atomic >= floorAtomic && atomic <= PR_GATE_MAX_BURN_ATOMIC ? atomic : null;
}

/** Only ever called with a repository GitHub just described and a maintainer GitHub just confirmed. */
export async function savePrGateConfig(db: Firestore, repo: PrGateInstallation, choice: PrGateChoice,
  by: PrGateAccount, now: number): Promise<PrGateConfig> {
  const name_key = repo.fullName.toLowerCase();
  const saved = await db.runTransaction(async (tx) => {
    const ref = row(db, repo.repoId);
    const prior = (await tx.get(ref)).data() as PrGateConfig | undefined;
    const stillOn = prior?.enabled === true && prior.owner_id === repo.ownerId;
    const next: PrGateConfig = {
      repo_id: repo.repoId, full_name: repo.fullName, name_key, owner_id: repo.ownerId, private: repo.private, facts_at: now,
      installation_id: repo.installationId, enabled: choice.enabled,
      enabled_at: choice.enabled && !stillOn ? now : prior?.enabled_at ?? now,
      burn_atomic: choice.burnAtomic.toString(), exempt_bots: choice.exemptBots, reviewers: choice.reviewers,
      set_by: by, updated_at: now, off_reason: choice.enabled ? null : 'maintainer',
      sweep_after: choice.enabled ? prior?.sweep_after ?? now : null, due_after: prior?.due_after ?? null,
    };
    tx.set(ref, next);
    return next;
  });
  await releaseName(db, name_key, repo.repoId);
  return saved;
}

/** GitHub gives a name to one repository at a time: any other row still holding it is out of date. */
async function releaseName(db: Firestore, nameKey: string, repoId: number): Promise<void> {
  const holders = await db.collection(PR_GATE_CONFIGS_COLLECTION).where('name_key', '==', nameKey).limit(20).get();
  for (const doc of holders.docs) if (doc.id !== String(repoId)) await row(db, Number(doc.id)).update({ name_key: null });
}

/**
 * What GitHub said about the repository at `at`: its name, and whether it is private. Returns the
 * gate as it now stands. An answer older than the last one applied changes nothing.
 */
export async function recordPrGateFacts(db: Firestore, repoId: number, facts: { fullName: string; private: boolean }, at: number,
  sameForMs = 0): Promise<PrGateConfig | null> {
  const result = await db.runTransaction(async (tx) => {
    const ref = row(db, repoId);
    const config = (await tx.get(ref)).data() as PrGateConfig | undefined;
    if (!config || at < (config.facts_at ?? 0)) return { config: config ?? null, renamed: false };
    const renamed = facts.fullName !== config.full_name;
    if (!renamed && facts.private === config.private && at - (config.facts_at ?? 0) <= sameForMs) return { config, renamed };
    const change = { full_name: facts.fullName, name_key: renamed ? facts.fullName.toLowerCase() : config.name_key, private: facts.private, facts_at: at };
    tx.update(ref, change);
    return { config: { ...config, ...change }, renamed };
  });
  if (result.renamed) await releaseName(db, facts.fullName.toLowerCase(), repoId);
  return result.config;
}

/** The App can no longer act here, or the repository has a new owner. Pull requests stay as they are. */
async function endPrGate(db: Firestore, repoId: number, installationId: number, reason: 'app_removed' | 'transferred', at: number): Promise<void> {
  await db.runTransaction(async (tx) => {
    const ref = row(db, repoId);
    const config = (await tx.get(ref)).data() as PrGateConfig | undefined;
    // A delivery older than the maintainer's latest choice describes an installation they have since replaced.
    if (!config || config.installation_id !== installationId || at < config.updated_at) return;
    tx.update(ref, { enabled: false, installation_id: null, off_reason: reason, sweep_after: null });
  });
}

/** `installation` and `installation_repositories` deliveries: the App lost access to one repository or to all of them. */
export async function applyPrGateInstallationEvent(db: Firestore, eventType: string, payload: Record<string, unknown>, receivedAt: number): Promise<void> {
  const installationId = objectOf(payload.installation).id;
  if (typeof installationId !== 'number' || !Number.isSafeInteger(installationId)) return;
  if (eventType === 'installation_repositories' && payload.action === 'removed' && Array.isArray(payload.repositories_removed)) {
    for (const removed of payload.repositories_removed) {
      const id = objectOf(removed).id;
      if (typeof id === 'number' && Number.isSafeInteger(id)) await endPrGate(db, id, installationId, 'app_removed', receivedAt);
    }
  }
  if (eventType === 'installation' && (payload.action === 'deleted' || payload.action === 'suspend')) {
    // An ended row leaves this query, so each page is new until none is left.
    const seen = new Set<string>();
    for (;;) {
      const rows = await db.collection(PR_GATE_CONFIGS_COLLECTION).where('installation_id', '==', installationId).limit(200).get();
      const fresh = rows.docs.filter((doc) => !seen.has(doc.id));
      for (const doc of fresh) { seen.add(doc.id); await endPrGate(db, Number(doc.id), installationId, 'app_removed', receivedAt); }
      if (fresh.length === 0 || rows.docs.length < 200) return;
    }
  }
}

/**
 * Which gate a signed delivery about a repository belongs to; null when it has none. The repository's
 * id decides. A new name is recorded, and a new owner or installation ends the gate: the people who
 * turned it on no longer speak for the repository.
 */
export async function prGateForDelivery(db: Firestore, payload: Record<string, unknown>, receivedAt: number): Promise<PrGateRepository | null> {
  const repository = objectOf(payload.repository);
  const key = prGateKey(repository.id);
  if (key === null || typeof repository.full_name !== 'string') return null;
  if (isOwnPrGateRepository(key)) return repository.full_name === PR_GATE_REPOSITORIES[key].name ? key : null;
  const config = await readPrGateConfig(db, prGateRepoId(key));
  if (!config || config.installation_id === null) return null;
  if (objectOf(payload.installation).id !== config.installation_id || objectOf(repository.owner).id !== config.owner_id) {
    await endPrGate(db, config.repo_id, config.installation_id, 'transferred', receivedAt);
    return null;
  }
  const current = await recordPrGateFacts(db, config.repo_id, { fullName: repository.full_name, private: repository.private !== false }, receivedAt);
  // The gate's pages are public, so it does nothing on a private repository.
  return !current || current.private ? null : key;
}

const clients = new WeakMap<Firestore, GitHubPrApi>();
/** The App's GitHub client for this database, shared so its short-lived tokens are reused. */
export function prGateApiFor(db: Firestore): GitHubPrApi {
  let client = clients.get(db);
  if (!client) clients.set(db, client = new GitHubPrApi(process.env, (repoId) => prGateInstallationOf(db, repoId)));
  return client;
}
