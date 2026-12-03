/**
 * Every commit a push introduces mints exactly once — per commit, across forges,
 * repositories and people — and a git identity credits only a wallet that proved it.
 *
 * Adversarial cases, each with its RED control in the same test:
 *  - a 3-commit push mints 3 (GitHub, GitLab, Bitbucket), never just the tip;
 *  - a ref moved onto existing commits mints 0 (GitHub `distinct: false`, a Bitbucket
 *    change that lists no commit), and a Bitbucket tip never stands in for work;
 *  - two people pushing the same SHA (two branches, two repositories) mint it once;
 *  - a historical SHA replayed after registration never mints (GitLab: pushed before
 *    registration; Bitbucket: already reachable from another ref, so not introduced by the push);
 *  - a commit another actor's witness (a device) already recorded never mints for someone else;
 *  - an author mapping whose wallet never proved the identity credits nothing;
 *  - a person's own GitLab/Bitbucket commit earns for that person through the identity
 *    the forge confirmed to them, and a stranger's commit in the same push does not;
 *  - truncated push payloads are completed from the provider, each commit confirmed.
 */
import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { handleGitHubWebhook, synthesizeGitHubPushCommits, GITHUB_PUSH_COMMIT_LIST_MAX } from './github-webhook';
import { handleGitLabWebhook } from './gitlab-webhook';
import { handleBitbucketWebhook } from './bitbucket-webhook';
import * as forgeConfirmation from './forge-commit-confirmation';
import { createServiceInstall } from './service-installs';
import { FORGE_COMMIT_LEDGER_COLLECTION, claimForgeCommit } from './forge-commit-ledger';
import { makeWitnessFakeDeps } from './__test-helpers__/witness-fake-deps';
import { makeMeterActKeyDoc } from '../../__test-helpers__/pe-doc-fixtures';
import { proveForgeAccountForTest, createProvenAuthorMapping } from './__test-helpers__/prove-identity';
import {
  createVerifiedAuthorMapping,
  identityProvenByWallet,
  normalizeAuthorKey,
} from '../agent-attribution/author-mappings';

type Store = Map<string, Map<string, Record<string, unknown>>>;

const GH_CONFIG = { enabled: true, webhookSecret: 'g'.repeat(64), appSlug: null };
const GL_CONFIG = { enabled: true, webhookSecret: 'gitlab-secret-token-at-least-32-characters-long', baseUrl: null };
const BB_CONFIG = { enabled: true, webhookSecret: 'bitbucket-webhook-secret-at-least-32-characters', baseUrl: null };

const sha = (n: number): string => n.toString(16).padStart(40, 'c');
const REGISTERED_AT = Date.UTC(2026, 10, 1);
const AFTER_REG = '2026-11-20T10:00:00.000Z';
const BEFORE_REG = '2026-10-01T10:00:00.000Z';

function seedOwnerWallet(store: Store, docId: string, userId: string): void {
  if (!store.has('wallets')) store.set('wallets', new Map());
  store.get('wallets')!.set(docId, { id: docId, type: 'human', user_id: userId, address: `0x${'1'.repeat(40)}` });
}

function registerInstallsAt(store: Store, atMs = REGISTERED_AT): void {
  for (const doc of store.get('service_installs')?.values() ?? []) doc.installed_at = atMs;
}

function commitActs(enqueued: Array<{ pe: Record<string, unknown>; intake: { actor_id: string } }>, actionType: string) {
  return enqueued.filter((a) => a.pe.action_type === actionType)
    .map((a) => [a.intake.actor_id, (a.pe.metadata as Record<string, unknown>).commit_sha]);
}

// =============================================================================
// GitHub
// =============================================================================

function ghPush(params: {
  installation: number; owner?: { login: string; id: number }; repo?: string;
  commits: Array<{ id: string; distinct: boolean; username?: string; email?: string }>;
  ref?: string; sender?: { id: number; login: string; type: string };
}): string {
  const owner = params.owner ?? { login: 'octocat', id: 21031067 };
  const commits = params.commits.map((c) => ({
    id: c.id, distinct: c.distinct, added: ['x.ts'], removed: [], modified: [],
    author: { email: c.email ?? `${c.username ?? owner.login}@users.noreply.github.com`, username: c.username ?? owner.login },
  }));
  const head = commits[commits.length - 1] ?? null;
  return JSON.stringify({
    ref: params.ref ?? 'refs/heads/main', before: 'b'.repeat(40), after: head?.id ?? sha(999),
    repository: { full_name: params.repo ?? `${owner.login}/repo`, owner: { ...owner, type: 'User' } },
    head_commit: head, commits, installation: { id: params.installation },
    sender: params.sender ?? { id: owner.id, login: owner.login, type: 'User' },
  });
}

function deliverGh(deps: unknown, rawBody: string, deliveryId: string, eventType = 'push') {
  return handleGitHubWebhook(deps as never, {
    rawBody, eventType, deliveryId, config: GH_CONFIG,
    signatureHeader: `sha256=${crypto.createHmac('sha256', GH_CONFIG.webhookSecret).update(rawBody).digest('hex')}`,
  });
}

describe('GitHub: one witness per commit a push introduces', () => {
  it('a 3-commit push mints 3, each to its own author (RED: the tip alone was one)', async () => {
    const { deps, store, enqueued } = makeWitnessFakeDeps();
    await createServiceInstall(deps.db as never, { user_id: 'user_1', provider: 'github', installation_id: '42' });
    seedOwnerWallet(store, 'wallet_user_1', 'user_1');
    const res = await deliverGh(deps, ghPush({ installation: 42, commits: [1, 2, 3].map((n) => ({ id: sha(n), distinct: true })) }), 'd1');
    expect(res.status).toBe(200);
    expect(commitActs(enqueued, 'service:github_commit')).toEqual([['user_1', sha(1)], ['user_1', sha(2)], ['user_1', sha(3)]]);
    expect((res.body.commits as unknown[]).length).toBe(3);
  });

  it('a ref moved onto existing commits mints 0; a branch created at an existing commit mints 0', async () => {
    const { deps, store, enqueued } = makeWitnessFakeDeps();
    await createServiceInstall(deps.db as never, { user_id: 'user_1', provider: 'github', installation_id: '42' });
    seedOwnerWallet(store, 'wallet_user_1', 'user_1');
    // GitHub lists the commits a fast-forward moved onto, as not distinct.
    const moved = await deliverGh(deps, ghPush({ installation: 42, commits: [{ id: sha(4), distinct: false }, { id: sha(5), distinct: false }] }), 'd-move');
    expect(moved.body).toEqual({ dropped: true, reason: 'no_commit_introduced_by_push' });
    const created = await deliverGh(deps, ghPush({ installation: 42, commits: [] }), 'd-create');
    expect(created.body.dropped).toBe(true);
    expect(enqueued).toHaveLength(0);
    // RED control: the same commits introduced by the push (distinct) mint.
    await deliverGh(deps, ghPush({ installation: 42, commits: [{ id: sha(4), distinct: true }] }), 'd-new');
    expect(commitActs(enqueued, 'service:github_commit')).toEqual([['user_1', sha(4)]]);
  });

  it('two people pushing the same SHA (two repositories) mint it once; RED: without the ledger it minted twice', async () => {
    const { deps, store, enqueued } = makeWitnessFakeDeps();
    await createServiceInstall(deps.db as never, { user_id: 'user_a', provider: 'github', installation_id: '1' });
    await createServiceInstall(deps.db as never, { user_id: 'user_b', provider: 'github', installation_id: '2' });
    seedOwnerWallet(store, 'wallet_user_a', 'user_a');
    seedOwnerWallet(store, 'wallet_user_b', 'user_b');
    // The same commit (authored under each owner's login, as a mirror would carry it) reaches two repositories.
    const a = { login: 'alice', id: 1001 };
    const b = { login: 'bob', id: 1002 };
    await deliverGh(deps, ghPush({ installation: 1, owner: a, commits: [{ id: sha(7), distinct: true }] }), 'da');
    const second = await deliverGh(deps, ghPush({ installation: 2, owner: b, commits: [{ id: sha(7), distinct: true }] }), 'db');
    expect(second.body).toEqual({ dropped: true, reason: 'commit_already_witnessed' });
    expect(commitActs(enqueued, 'service:github_commit')).toEqual([['user_a', sha(7)]]);
    // Two guards stop it. With the ledger entry gone, A's recorded act still holds the commit.
    store.get(FORGE_COMMIT_LEDGER_COLLECTION)!.clear();
    expect((await deliverGh(deps, ghPush({ installation: 2, owner: b, commits: [{ id: sha(7), distinct: true }] }), 'db2')).body)
      .toEqual({ dropped: true, reason: 'commit_already_witnessed' });
    // RED: with neither, the second push would mint the same commit again.
    store.get(FORGE_COMMIT_LEDGER_COLLECTION)!.clear();
    store.get('meter_act_keys_v1')!.clear();
    await deliverGh(deps, ghPush({ installation: 2, owner: b, commits: [{ id: sha(7), distinct: true }] }), 'db3');
    expect(commitActs(enqueued, 'service:github_commit')).toEqual([['user_a', sha(7)], ['user_b', sha(7)]]);
  });

  it('a merged PR naming a commit a push already recorded earns nothing new', async () => {
    const { deps, store, enqueued } = makeWitnessFakeDeps();
    await createServiceInstall(deps.db as never, { user_id: 'user_1', provider: 'github', installation_id: '42' });
    seedOwnerWallet(store, 'wallet_user_1', 'user_1');
    await deliverGh(deps, ghPush({ installation: 42, commits: [{ id: sha(8), distinct: true }] }), 'd-push');
    const pr = JSON.stringify({
      action: 'closed', installation: { id: 42 },
      repository: { full_name: 'octocat/repo', owner: { login: 'octocat', id: 21031067, type: 'User' } },
      pull_request: { merged: true, merge_commit_sha: sha(8), number: 3, additions: 1, deletions: 0, changed_files: 1,
        base: { ref: 'main' }, user: { login: 'octocat' } },
    });
    const res = await deliverGh(deps, pr, 'd-pr', 'pull_request');
    expect(res.body).toEqual({ dropped: true, reason: 'commit_already_witnessed' });
    expect(enqueued.filter((a) => a.pe.action_type === 'service:github_pr_merged')).toHaveLength(0);
  });

  it('an organization install owner\'s own commit credits them through their proven GitHub account (RED: unproven → unmapped)', async () => {
    const { deps, store, enqueued } = makeWitnessFakeDeps();
    await createServiceInstall(deps.db as never, { user_id: 'user_1', provider: 'github', installation_id: '42' });
    seedOwnerWallet(store, 'wallet_user_1', 'user_1');
    const org = (commitId: string) => {
      const body = JSON.parse(ghPush({ installation: 42, owner: { login: 'acme', id: 5005 }, commits: [{ id: commitId, distinct: true, username: 'dev' }] }));
      body.repository.owner.type = 'Organization';
      return JSON.stringify(body);
    };
    expect((await deliverGh(deps, org(sha(60)), 'd-org-0')).body.reason).toBe('unmapped_author');
    await proveForgeAccountForTest(deps.db, 'github', 'user_1', { accountId: '7001', username: 'dev' });
    await deliverGh(deps, org(sha(61)), 'd-org-1');
    expect(commitActs(enqueued, 'service:github_commit')).toEqual([['user_1', sha(61)]]);
  });

  it('a delivery listing GitHub\'s maximum is marked truncated; one below it is not', () => {
    const many = (n: number) => JSON.parse(ghPush({ installation: 1, commits: Array.from({ length: n }, (_, i) => ({ id: sha(i + 1), distinct: true })) }));
    expect(synthesizeGitHubPushCommits(many(GITHUB_PUSH_COMMIT_LIST_MAX))!.truncated).toBe(true);
    expect(synthesizeGitHubPushCommits(many(3))!.truncated).toBe(false);
    expect(synthesizeGitHubPushCommits(many(3))!.events).toHaveLength(3);
  });
});

// =============================================================================
// GitLab and Bitbucket: a fake provider at the HTTP level
// =============================================================================

interface FakeCommit {
  readonly email: string;
  readonly date: string;
  readonly user?: Record<string, unknown>;
}

class FakeForge {
  readonly gl = new Map<string, FakeCommit>();
  readonly bb = new Map<string, FakeCommit>();
  glEvents: Array<Record<string, unknown>> = [];
  glCompare: string[] = [];
  bbRefs: Array<{ type: string; name: string; target: { hash: string } }> = [];
  readonly bbParents = new Map<string, string[]>();
  bbOutage = false;
  readonly fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const glBase = 'https://gitlab.com/api/v4/projects/100';
    if (url.startsWith(glBase)) {
      const rest = url.slice(glBase.length);
      if (rest === '') return json(200, { id: 100, path_with_namespace: 'group/project' });
      const m = /^\/repository\/commits\/([0-9a-f]+)$/.exec(rest);
      if (m) {
        const c = this.gl.get(m[1]);
        return c ? json(200, { id: m[1], author_email: c.email, committed_date: c.date }) : json(404, { message: '404 Commit Not Found' });
      }
      if (rest.startsWith('/events?')) return json(200, new URL(url).searchParams.get('page') === '1' ? this.glEvents : []);
      if (rest.startsWith('/repository/compare?')) {
        return json(200, { commits: this.glCompare.map((id) => ({ id, author_email: this.gl.get(id)?.email })) });
      }
      if (rest.startsWith('/repository/merge_base?')) {
        const [a, b] = new URL(url).searchParams.getAll('refs[]');
        return json(200, { id: a === b ? a : '1'.repeat(40) });
      }
      return json(404, { message: 'not found' });
    }
    const bbBase = 'https://api.bitbucket.org/2.0/repositories/workspace/repo';
    if (url.startsWith(bbBase)) {
      const rest = url.slice(bbBase.length);
      if (rest === '') return json(200, { uuid: '{a1b2c3d4-1111-2222-3333-444455556666}', full_name: 'workspace/repo' });
      const m = /^\/commit\/([0-9a-f]+)$/.exec(rest);
      if (m) {
        const c = this.bb.get(m[1]);
        return c ? json(200, { hash: m[1], date: c.date, author: { raw: `A <${c.email}>`, ...(c.user ? { user: c.user } : {}) } })
          : json(404, { type: 'error' });
      }
      if (rest.startsWith('/refs?')) return json(200, { values: this.bbRefs });
      if (rest.startsWith('/commits?') && init?.method === 'POST') {
        if (this.bbOutage) return json(503, { type: 'error' });
        // Bitbucket's commit graph: reachable from `include`, not from any `exclude`.
        const form = new URLSearchParams(String(init.body));
        if (!this.bb.has(form.get('include') ?? '')) return json(404, { type: 'error' });
        const reach = (from: string): Set<string> => {
          const seen = new Set<string>(); const stack = [from];
          while (stack.length) { const c = stack.pop()!; if (seen.has(c)) continue; seen.add(c); stack.push(...(this.bbParents.get(c) ?? [])); }
          return seen;
        };
        const excluded = new Set<string>(); for (const x of form.getAll('exclude')) for (const c of reach(x)) excluded.add(c);
        const values = [...reach(form.get('include') ?? '')].filter((c) => this.bb.has(c) && !excluded.has(c))
          .map((hash) => ({ hash, date: this.bb.get(hash)!.date, author: { raw: `A <${this.bb.get(hash)!.email}>` } }));
        return json(200, { values });
      }
      return json(404, { type: 'error' });
    }
    return json(599, { message: 'unexpected host' });
  }) as unknown as typeof fetch;
}

let spies: jest.SpyInstance[] = [];
function useForge(forge: FakeForge): void {
  const confirm = forgeConfirmation.confirmForgeCommits;
  const range = forgeConfirmation.fetchProviderPushCommits;
  const introduced = forgeConfirmation.fetchBitbucketIntroducedCommits;
  spies = [
    jest.spyOn(forgeConfirmation, 'confirmForgeCommits').mockImplementation((repo, commits, token) => confirm(repo, commits, token, forge.fetch)),
    jest.spyOn(forgeConfirmation, 'fetchProviderPushCommits').mockImplementation((repo, from, to, token) => range(repo, from, to, token, forge.fetch)),
    jest.spyOn(forgeConfirmation, 'fetchBitbucketIntroducedCommits').mockImplementation((repo, intro, token) => introduced(repo, intro, token, forge.fetch)),
  ];
}
afterEach(() => { for (const s of spies) s.mockRestore(); spies = []; });

const GL_PROOF = { method: 'deploy_key', key_fingerprint: 'SHA256:' + 'A'.repeat(43), verified_at: 1, project_path: 'group/project' } as const;
const BB_PROOF = { method: 'deploy_key', key_fingerprint: 'SHA256:' + 'B'.repeat(43), verified_at: 1, project_path: 'workspace/repo' } as const;
const BB_UUID = 'a1b2c3d4-1111-2222-3333-444455556666';

async function gitlabRig() {
  const rig = makeWitnessFakeDeps();
  const { doc } = await createServiceInstall(rig.deps.db as never, {
    user_id: 'wallet_owner', provider: 'gitlab', installation_id: '100', control_proof: GL_PROOF,
  });
  registerInstallsAt(rig.store);
  seedOwnerWallet(rig.store, 'wallet_owner', 'owner-user');
  const forge = new FakeForge();
  useForge(forge);
  const deliver = (commits: Array<{ id: string; email: string }>, deliveryId: string, extra: Record<string, unknown> = {}) =>
    handleGitLabWebhook(rig.deps as never, {
      rawBody: JSON.stringify({
        object_kind: 'push', before: 'b'.repeat(40), after: commits[commits.length - 1]?.id ?? sha(999), ref: 'refs/heads/main',
        project: { id: 100, path_with_namespace: 'group/project' },
        commits: commits.map((c) => ({ id: c.id, author: { email: c.email }, added: [], removed: [], modified: ['a'] })),
        total_commits_count: commits.length, ...extra,
      }),
      tokenHeader: doc.webhook_secret!, eventType: 'Push Hook', deliveryId, config: GL_CONFIG,
    });
  return { ...rig, forge, deliver };
}

describe('GitLab: a person\'s own commits, each confirmed, each once', () => {
  it('the owner\'s own 3-commit push mints 3 to the owner through the identity GitLab confirmed (RED: unproven → 0)', async () => {
    const r = await gitlabRig();
    for (const n of [1, 2, 3]) r.forge.gl.set(sha(n), { email: 'owner@example.com', date: AFTER_REG });
    r.forge.gl.set(sha(4), { email: 'stranger@example.com', date: AFTER_REG });
    const commits = [1, 2, 3, 4].map((n) => ({ id: sha(n), email: n === 4 ? 'stranger@example.com' : 'owner@example.com' }));
    // RED: before the owner proves the identity, nothing is attributed — no install-owner default.
    expect((await r.deliver(commits, 'd0')).body).toEqual({ dropped: true, reason: 'unmapped_author' });
    expect(r.enqueued).toHaveLength(0);
    await proveForgeAccountForTest(r.deps.db, 'gitlab', 'wallet_owner', { accountId: '501', username: 'owner', emails: ['owner@example.com'] });
    const res = await r.deliver(commits, 'd1');
    expect(commitActs(r.enqueued, 'service:gitlab_push')).toEqual([['owner-user', sha(1)], ['owner-user', sha(2)], ['owner-user', sha(3)]]);
    expect((res.body.commits as Array<{ provider_confirmation: string }>).every((c) => c.provider_confirmation === 'confirmed')).toBe(true);
  });

  it('a historical SHA pushed before registration never mints; RED: the same commit first pushed after registration does', async () => {
    const r = await gitlabRig();
    await proveForgeAccountForTest(r.deps.db, 'gitlab', 'wallet_owner', { accountId: '501', emails: ['owner@example.com'] });
    r.forge.gl.set(sha(5), { email: 'owner@example.com', date: BEFORE_REG });
    r.forge.glEvents = [{ author_id: 501, author_username: 'owner', created_at: '2026-10-02T00:00:00.000Z',
      push_data: { action: 'pushed', ref_type: 'branch', commit_to: sha(5) } }];
    const replay = await r.deliver([{ id: sha(5), email: 'owner@example.com' }], 'd-replay');
    expect(replay.body.provider_confirmation).toBe('pending');
    expect(r.enqueued[0].pe.metadata).toMatchObject({ verified: false });
    const answer = await forgeConfirmation.confirmForgeCommits(
      { provider: 'gitlab', installationId: '100', projectPath: 'group/project' },
      { required: [sha(5)], author: { subject: { kind: 'push', receivedAtMs: Date.now(), registeredAtMs: REGISTERED_AT }, accepts: async () => true } },
      null, r.forge.fetch);
    expect(answer).toEqual({ status: 'not_found', reason: 'commit_pushed_before_registration' });
    // RED: GitLab's record shows the first push after registration.
    r.forge.glEvents = [{ ...r.forge.glEvents[0], created_at: '2026-11-21T00:00:00.000Z' }];
    expect((await forgeConfirmation.confirmForgeCommits(
      { provider: 'gitlab', installationId: '100', projectPath: 'group/project' },
      { required: [sha(5)], author: { subject: { kind: 'push', receivedAtMs: Date.now(), registeredAtMs: REGISTERED_AT }, accepts: async () => true } },
      null, r.forge.fetch)).status).toBe('confirmed');
  });

  it('an author mapping whose agent never proved the identity credits nothing (RED: proven → credited)', async () => {
    const r = await gitlabRig();
    r.forge.gl.set(sha(6), { email: 'victim@example.com', date: AFTER_REG });
    // The owner maps a stranger's email to their agent with only the agent's consent.
    await createVerifiedAuthorMapping(r.deps.db as never, {
      provider: 'gitlab', forgeAccountId: 'group/project', sourceOwnerWalletId: 'wallet_owner',
      agentWalletId: 'agent_wallet', agentId: 'agent_1', agentAddress: '0x2',
      authorKey: normalizeAuthorKey({ type: 'email', value: 'victim@example.com' })!,
    });
    expect((await r.deliver([{ id: sha(6), email: 'victim@example.com' }], 'd-unproven')).body.reason).toBe('unmapped_author');
    expect(r.enqueued).toHaveLength(0);
    await proveForgeAccountForTest(r.deps.db, 'gitlab', 'agent_wallet', { accountId: '777', emails: ['victim@example.com'] });
    await r.deliver([{ id: sha(6), email: 'victim@example.com' }], 'd-proven');
    expect(commitActs(r.enqueued, 'service:gitlab_push')).toEqual([['agent_1', sha(6)]]);
  });

  it('a truncated delivery is completed from GitLab, every commit confirmed and minted once', async () => {
    const r = await gitlabRig();
    await proveForgeAccountForTest(r.deps.db, 'gitlab', 'wallet_owner', { accountId: '501', emails: ['owner@example.com'] });
    for (const n of [11, 12, 13]) r.forge.gl.set(sha(n), { email: 'owner@example.com', date: AFTER_REG });
    r.forge.glCompare = [sha(11), sha(12), sha(13)];
    await r.deliver([{ id: sha(13), email: 'owner@example.com' }], 'd-trunc', { total_commits_count: 3 });
    expect(commitActs(r.enqueued, 'service:gitlab_push').map(([, c]) => c).sort()).toEqual([sha(11), sha(12), sha(13)]);
    // A second delivery naming the same push (a replay under a fresh id) records nothing more.
    await r.deliver([{ id: sha(13), email: 'owner@example.com' }], 'd-trunc-2', { total_commits_count: 3 });
    expect(commitActs(r.enqueued, 'service:gitlab_push')).toHaveLength(3);
  });
});

// =============================================================================
// Bitbucket
// =============================================================================

async function bitbucketRig() {
  const rig = makeWitnessFakeDeps();
  const { doc } = await createServiceInstall(rig.deps.db as never, {
    user_id: 'wallet_owner', provider: 'bitbucket', installation_id: BB_UUID, control_proof: BB_PROOF,
  });
  registerInstallsAt(rig.store);
  seedOwnerWallet(rig.store, 'wallet_owner', 'owner-user');
  await proveForgeAccountForTest(rig.deps.db, 'bitbucket', 'wallet_owner', { accountId: '557058:owner', emails: ['owner@example.com'] });
  const forge = new FakeForge();
  useForge(forge);
  const deliver = (changes: Array<Record<string, unknown>>, deliveryId: string) => {
    const rawBody = JSON.stringify({
      push: { changes }, actor: { type: 'user', account_id: '557058:owner' },
      repository: { uuid: `{${BB_UUID}}`, full_name: 'workspace/repo' },
    });
    return handleBitbucketWebhook(rig.deps as never, {
      rawBody, eventKey: 'repo:push', deliveryId, config: BB_CONFIG,
      signatureHeader: `sha256=${crypto.createHmac('sha256', doc.webhook_secret!).update(rawBody).digest('hex')}`,
    });
  };
  const change = (branch: string, oldSha: string | null, newSha: string, listed: string[], truncated = false) => ({
    new: { type: 'branch', name: branch, target: { hash: newSha } },
    old: oldSha === null ? null : { type: 'branch', name: branch, target: { hash: oldSha } },
    commits: listed.map((hash) => ({ hash, author: { raw: `A <${forge.bb.get(hash)?.email ?? 'owner@example.com'}>` } })),
    truncated, closed: false,
  });
  return { ...rig, forge, deliver, change };
}

describe('Bitbucket: every branch, every commit the push introduced, never a bare tip', () => {
  /** `main` at `head`, whose history is `chain` (oldest first). */
  function history(r: Awaited<ReturnType<typeof bitbucketRig>>, chain: number[], date = AFTER_REG): void {
    chain.forEach((n, i) => {
      r.forge.bb.set(sha(n), { email: 'owner@example.com', date });
      if (i > 0) r.forge.bbParents.set(sha(n), [sha(chain[i - 1])]);
    });
  }

  it('a push updating two branches mints each branch\'s new commit once (RED: the first branch alone was one)', async () => {
    const r = await bitbucketRig();
    history(r, [20, 21]);
    r.forge.bb.set(sha(22), { email: 'owner@example.com', date: AFTER_REG });
    r.forge.bbParents.set(sha(22), [sha(20)]);
    r.forge.bbRefs = [{ type: 'branch', name: 'main', target: { hash: sha(21) } }, { type: 'branch', name: 'dev', target: { hash: sha(22) } },
      { type: 'branch', name: 'stable', target: { hash: sha(20) } }];
    await r.deliver([r.change('main', sha(20), sha(21), [sha(21)]), r.change('dev', sha(20), sha(22), [sha(22)])], 'd1');
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(21)], ['owner-user', sha(22)]]);
  });

  it('RED control: a replayed historical SHA already reachable from main mints 0, whatever the delivery lists', async () => {
    const r = await bitbucketRig();
    history(r, [23, 24, 25]);
    r.forge.bbRefs = [{ type: 'branch', name: 'main', target: { hash: sha(25) } }];
    // The registrant replays old work on a "new" branch; the delivery even lists the commits.
    const replay = await r.deliver([r.change('replay', null, sha(24), [sha(24), sha(23)])], 'd-replay');
    expect(replay.body).toEqual({ dropped: true, reason: 'no_commit_introduced_by_push' });
    // A branch moved onto existing work, listing nothing, introduces nothing either.
    expect((await r.deliver([r.change('release', sha(23), sha(25), [])], 'd-move')).body.reason).toBe('no_commit_introduced_by_push');
    expect(r.enqueued).toHaveLength(0);
  });

  it('an old-dated commit a push introduces for the first time mints once; a second push of it mints nothing', async () => {
    const r = await bitbucketRig();
    history(r, [26]);
    // Committed long before the repository was connected, pushed for the first time now.
    r.forge.bb.set(sha(27), { email: 'owner@example.com', date: BEFORE_REG });
    r.forge.bbParents.set(sha(27), [sha(26)]);
    r.forge.bbRefs = [{ type: 'branch', name: 'main', target: { hash: sha(26) } }, { type: 'branch', name: 'feature', target: { hash: sha(27) } }];
    const first = await r.deliver([r.change('feature', null, sha(27), [sha(27)])], 'd-first');
    expect(first.body.provider_confirmation).toBe('confirmed');
    // Main fast-forwards onto it: reachable from feature now, so introduced by nothing new.
    r.forge.bbRefs = [{ type: 'branch', name: 'main', target: { hash: sha(27) } }, { type: 'branch', name: 'feature', target: { hash: sha(27) } }];
    expect((await r.deliver([r.change('main', sha(26), sha(27), [sha(27)])], 'd-ff')).body.reason).toBe('no_commit_introduced_by_push');
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(27)]]);
  });

  it('when Bitbucket cannot be asked, the listed commits are held, never minted', async () => {
    const r = await bitbucketRig();
    history(r, [28]);
    r.forge.bbOutage = true;
    const res = await r.deliver([r.change('main', null, sha(28), [sha(28)])], 'd-outage');
    expect(res.body.provider_confirmation).toBe('pending');
    expect(r.enqueued[0].pe.metadata).toMatchObject({ verified: false });
    const held = await forgeConfirmation.readForgeCommitConfirmation(r.deps.db as never, String(res.body.pe_id));
    expect(held?.push_introduction).toEqual({ newSha: sha(28), oldShas: [], updatedBranches: ['main'] });
  });

  it('a held commit another actor\'s device witnessed meanwhile never confirms (RED: without that act it confirms)', async () => {
    const r = await bitbucketRig();
    history(r, [29]);
    r.forge.bbOutage = true;
    const res = await r.deliver([r.change('main', null, sha(29), [sha(29)])], 'd-held');
    const held = (await forgeConfirmation.readForgeCommitConfirmation(r.deps.db as never, String(res.body.pe_id)))!;
    r.forge.bbOutage = false;
    r.forge.bbRefs = [{ type: 'branch', name: 'main', target: { hash: sha(29) } }];
    r.store.set('meter_act_keys_v1', r.store.get('meter_act_keys_v1') ?? new Map());
    r.store.get('meter_act_keys_v1')!.set('pe_device_a', makeMeterActKeyDoc({
      peId: 'pe_device_a', actorId: 'person-a', peHash: 'h', actionType: 'coding_session', commitSha: sha(29),
    }) as unknown as Record<string, unknown>);
    expect(await forgeConfirmation.confirmHeldForgeCommit(r.deps.db as never, held, r.forge.fetch))
      .toEqual({ status: 'not_found', reason: 'commit_witnessed_for_another_actor' });
    r.store.get('meter_act_keys_v1')!.delete('pe_device_a');
    expect((await forgeConfirmation.confirmHeldForgeCommit(r.deps.db as never, held, r.forge.fetch)).status).toBe('confirmed');
  });

  it('a push of more than five commits is read in full from Bitbucket\'s own graph', async () => {
    const r = await bitbucketRig();
    history(r, [30, 31, 32, 33, 34, 35, 36]);
    r.forge.bbRefs = [{ type: 'branch', name: 'main', target: { hash: sha(36) } }];
    await r.deliver([r.change('main', sha(30), sha(36), [36, 35, 34, 33, 32].map(sha), true)], 'd-trunc');
    expect(commitActs(r.enqueued, 'service:bitbucket_push').map(([, c]) => c).sort()).toEqual([31, 32, 33, 34, 35, 36].map(sha));
  });
});

describe('a commit another actor\'s witness already recorded never mints for someone else', () => {
  it('RED control: a device-witnessed SHA under person A, then a forge push attributing it to B → 0', async () => {
    const r = await gitlabRig();
    await proveForgeAccountForTest(r.deps.db, 'gitlab', 'wallet_owner', { accountId: '501', emails: ['owner@example.com'] });
    r.forge.gl.set(sha(50), { email: 'owner@example.com', date: AFTER_REG });
    r.forge.gl.set(sha(51), { email: 'owner@example.com', date: AFTER_REG });
    // Person A's own device witnessed sha(50).
    r.store.set('meter_act_keys_v1', r.store.get('meter_act_keys_v1') ?? new Map());
    r.store.get('meter_act_keys_v1')!.set('pe_device_a', makeMeterActKeyDoc({
      peId: 'pe_device_a', actorId: 'person-a', peHash: 'h', actionType: 'coding_session', commitSha: sha(50),
    }) as unknown as Record<string, unknown>);
    const res = await r.deliver([{ id: sha(50), email: 'owner@example.com' }, { id: sha(51), email: 'owner@example.com' }], 'd-cross');
    // The control commit in the same push mints; the device-held one does not.
    expect(commitActs(r.enqueued, 'service:gitlab_push')).toEqual([['owner-user', sha(51)]]);
    expect((res.body.commits as unknown[]).length).toBe(1);
  });
});

// =============================================================================
// The ledger and the identity proof
// =============================================================================

describe('the per-commit ledger and identity proofs', () => {
  it('the ledger is keyed by commit alone: a retry of the holder goes on, any other witness is refused', async () => {
    const { deps } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    const base = { commitSha: sha(40), provider: 'github' as const, repo: 'a/b', actorId: 'x' };
    expect(await claimForgeCommit(db, { ...base, holderKey: 'github:d1:x' })).toBe('claimed');
    expect(await claimForgeCommit(db, { ...base, holderKey: 'github:d1:x' })).toBe('already_held');
    expect(await claimForgeCommit(db, { ...base, holderKey: 'gitlab:d9:x', provider: 'gitlab', actorId: 'y' })).toBe('held_by_other');
    expect(await claimForgeCommit(db, { ...base, commitSha: sha(40).toUpperCase(), holderKey: 'pe:z' })).toBe('held_by_other');
  });

  it('an account proven by two wallets proves neither; a revoked or unconfirmed proof proves nothing', async () => {
    const { deps } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    const email = normalizeAuthorKey({ type: 'email', value: 'dev@example.com' })!;
    await proveForgeAccountForTest(db, 'gitlab', 'wallet_a', { accountId: '900', emails: ['dev@example.com'] });
    expect(await identityProvenByWallet(db, 'gitlab', 'wallet_a', email)).toBe(true);
    expect(await identityProvenByWallet(db, 'bitbucket', 'wallet_a', email)).toBe(false);
    expect(await identityProvenByWallet(db, 'gitlab', 'wallet_b', email)).toBe(false);
    await proveForgeAccountForTest(db, 'gitlab', 'wallet_b', { accountId: '900', emails: ['dev@example.com'] });
    expect(await identityProvenByWallet(db, 'gitlab', 'wallet_a', email)).toBe(false);
    expect(await identityProvenByWallet(db, 'gitlab', 'wallet_b', email)).toBe(false);
    // A signature key has no forge proof at all.
    const key = normalizeAuthorKey({ type: 'signature_key', value: 'ab'.repeat(20) })!;
    await createProvenAuthorMapping(db, {
      provider: 'github', forgeAccountId: '1', sourceOwnerWalletId: 'o', agentWalletId: 'wallet_c', agentId: 'c', agentAddress: '0x3', authorKey: key,
    });
    expect(await identityProvenByWallet(db, 'github', 'wallet_c', key)).toBe(false);
  });
});
