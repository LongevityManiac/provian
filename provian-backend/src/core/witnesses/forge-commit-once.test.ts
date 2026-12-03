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
import { expandHeldGitHubRange, handleGitHubWebhook, synthesizeGitHubPushCommits, GITHUB_PUSH_COMMIT_LIST_MAX } from './github-webhook';
import { handleGitLabWebhook } from './gitlab-webhook';
import { handleBitbucketWebhook } from './bitbucket-webhook';
import * as forgeConfirmation from './forge-commit-confirmation';
import { createServiceInstall } from './service-installs';
import { FORGE_COMMIT_LEDGER_COLLECTION, claimForgeCommit, deliveryHolderKey, forgeCommitHolderPe } from './forge-commit-ledger';
import * as githubPushRange from './github-push-range';
import { provenDistinctCommits, type GitHubRequestFn } from './github-push-range';
import * as peUtils from '../agent-bank/pe-utils';
import {
  BITBUCKET_COVERED_CHAIN_MAX,
  BITBUCKET_REF_HEADS_COLLECTION,
  bitbucketRecordSize,
  readBitbucketRefHeads,
  recordBitbucketPushedHeads,
  recordBitbucketRefSnapshot,
} from './bitbucket-ref-heads';
import { FORGE_PUSH_RANGES_COLLECTION, holdForgePushRange, type ForgePushRangeRecord } from './forge-push-ranges';
import { sweepForgePushRanges } from './forge-push-range-sweep';
import type { ForgeCommitConfirmationRecord } from './forge-commit-confirmation';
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
    // RED: a link whose login matches proves nothing (a login can be renamed and re-taken).
    await proveForgeAccountForTest(deps.db, 'github', 'user_1', { accountId: '7001', username: 'dev' });
    expect((await deliverGh(deps, org(sha(62)), 'd-org-login')).body.reason).toBe('unmapped_author');
    // The commit's email GitHub verified for the account proves it.
    await proveForgeAccountForTest(deps.db, 'github', 'user_1', { accountId: '7001', username: 'dev', emails: ['dev@users.noreply.github.com'] });
    await deliverGh(deps, org(sha(61)), 'd-org-1');
    expect(commitActs(enqueued, 'service:github_commit')).toEqual([['user_1', sha(61)]]);
  });

  /**
   * A truncated GitHub push delivery: `listed` ending at `tip`, from `before`. Each listed
   * commit is new (`distinct`) unless `notNew` names it; listed commits are another
   * person's (unmapped), so only what a range reads can mint here.
   */
  async function bigPush(installation: number, listed: string[], tip: string, deliveryId: string,
    notNew: (id: string) => boolean = () => false) {
    const { deps, store, enqueued } = makeWitnessFakeDeps();
    await createServiceInstall(deps.db as never, { user_id: 'user_1', provider: 'github', installation_id: String(installation) });
    seedOwnerWallet(store, 'wallet_user_1', 'user_1');
    const body = JSON.parse(ghPush({ installation, commits: listed.map((id) => ({
      id, distinct: !notNew(id), username: 'stranger', email: 'stranger@example.com',
    })) }));
    body.after = tip;
    body.repository.id = 555;
    body.repository.default_branch = 'main';
    const res = await deliverGh(deps, JSON.stringify(body), deliveryId);
    const held = () => [...(store.get(FORGE_PUSH_RANGES_COLLECTION)?.values() ?? [])] as unknown as ForgePushRangeRecord[];
    return { deps, store, enqueued, res, held };
  }

  /**
   * GitHub at the API level: the push's compare (`b...tip`), each other head's compare
   * against the tip (the commits the tip has that the head does not), the repository's
   * heads, and installation tokens.
   */
  function fakeGitHub(params: { compare: string[]; tip: string; heads: Array<{ ref: string; sha: string }>; notInHead?: Record<string, string[]> }) {
    const calls: string[] = [];
    const page = <T,>(list: T[], path: string): T[] => {
      const n = Number(new URL(`https://x${path}`).searchParams.get('page'));
      return list.slice((n - 1) * 100, n * 100);
    };
    const request = async (method: string, path: string, token: string, payload?: unknown) => {
      calls.push(`${method} ${path.split('?')[0]}`);
      if (method === 'POST') {
        expect(payload).toEqual({ repository_ids: [555], permissions: { contents: 'read', metadata: 'read' } });
        return { token: 'ghs_installation', expires_at: '2099-01-01T00:00:00Z' };
      }
      expect(token).toBe('ghs_installation');
      if (path.includes('/git/matching-refs/heads')) return page(params.heads.map((h) => ({ ref: h.ref, object: { sha: h.sha } })), path);
      if (path.includes('/git/matching-refs/tags')) return [];
      const m = /\/compare\/([^.]+)\.\.\.([0-9a-f]+)\?/.exec(path);
      if (m === null) throw new Error(`unexpected ${path}`);
      const [, base, head] = m;
      expect(head).toBe(params.tip);
      if (base === params.tip) return { status: 'identical', commits: [] };
      // A linear history: a base on the push has exactly the commits after it beyond it.
      const at = params.compare.indexOf(base);
      const list = base === 'b'.repeat(40) ? params.compare
        : params.notInHead?.[base] ?? (at >= 0 ? params.compare.slice(at + 1) : params.compare);
      return { status: 'ahead', commits: page(list, path).map((id) => {
        // A linear history: each commit's parent is the one before it on the push.
        const at = params.compare.indexOf(id);
        return {
          sha: id, commit: { author: { email: 'octocat@users.noreply.github.com' } }, author: { login: 'octocat' },
          parents: [{ sha: at > 0 ? params.compare[at - 1] : 'b'.repeat(40) }],
        };
      }) };
    };
    return { request, calls };
  }
  const appEnv = () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    return { GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(), GITHUB_APP_ID: '4570525' };
  };
  const ghExpanders = (request: GitHubRequestFn, env: NodeJS.ProcessEnv) =>
    ({ github: (d: never, r: ForgePushRangeRecord) => expandHeldGitHubRange(d, r, { request, env }) }) as never;

  const sweepGh = (deps: unknown, request: GitHubRequestFn) =>
    sweepForgePushRanges(deps as never, { nowMs: Date.now() + 1000, expanders: ghExpanders(request, appEnv()) });
  /** With the heads read at intake answered as `heads` (null: not read). */
  async function withIntakeHeads<T>(heads: string[] | null, run: () => Promise<T>): Promise<T> {
    const spy = jest.spyOn(githubPushRange, 'snapshotGitHubRefHeads').mockResolvedValue(heads);
    try { return await run(); } finally { spy.mockRestore(); }
  }
  const linear = (base: number, n: number) => Array.from({ length: n }, (_, i) => sha(base + i));

  it('the commits beyond a delivery\'s list that descend from a listed new commit mint, read from GitHub\'s compare', async () => {
    // GitHub listed the oldest 2048 (all new); the 2 newest it could not list descend from them.
    const listed = linear(0x10000, GITHUB_PUSH_COMMIT_LIST_MAX);
    const extra = [sha(0x20001), sha(0x20002)];
    const { deps, enqueued, held } = await bigPush(42, listed, extra[1], 'd-big');
    expect(held()).toHaveLength(1);
    expect(held()[0]).toMatchObject({ provider: 'github', tip_sha: extra[1], base_sha: 'b'.repeat(40), repository_id: 555, intake_heads: null });
    expect(held()[0].exclude_shas).toHaveLength(GITHUB_PUSH_COMMIT_LIST_MAX);
    expect(held()[0].known_shas).toEqual([]);
    // No heads were read at intake: descendants of a new commit need none.
    const gh = fakeGitHub({ compare: [...listed, ...extra], tip: extra[1], heads: [{ ref: 'refs/heads/main', sha: extra[1] }] });
    expect(await sweepGh(deps, gh.request)).toMatchObject({ done: 1, recorded: 2 });
    expect(commitActs(enqueued, 'service:github_commit').map(([, c]) => c).sort()).toEqual(extra);
  });

  it('RED control: commits beyond the list that are older than it (not descendants), with no heads read at intake, mint 0', async () => {
    // GitHub listed the newest 2048 (all new); the 52 older ones might be anywhere already.
    const all = linear(0x30000, 2100);
    const tip = all[all.length - 1];
    const { deps, enqueued, held } = await bigPush(43, all.slice(52), tip, 'd-older');
    const gh = fakeGitHub({ compare: all, tip, heads: [{ ref: 'refs/heads/main', sha: tip }] });
    expect(await sweepGh(deps, gh.request)).toMatchObject({ abandoned: 1, recorded: 0 });
    expect(commitActs(enqueued, 'service:github_commit')).toHaveLength(0);
    expect(held()[0]).toMatchObject({ state: 'done', last_reason: 'heads_not_read_at_intake' });
  });

  it('older commits beyond the list mint when the heads were read at intake and no head (then or now) has them; a branch deleted since still counts', async () => {
    const all = linear(0x40000, 2100);
    const tip = all[all.length - 1];
    // Read at intake, no other head: the 52 are proven new.
    const fresh = await withIntakeHeads([], () => bigPush(44, all.slice(52), tip, 'd-heads-read'));
    expect(fresh.held()[0].intake_heads).toEqual([]);
    const gh = fakeGitHub({ compare: all, tip, heads: [{ ref: 'refs/heads/main', sha: tip }] });
    expect(await sweepGh(fresh.deps, gh.request)).toMatchObject({ done: 1, recorded: 52 });
    // RED control: `feature` had the 52 when the push arrived, and was deleted before the sweep.
    const merged = await withIntakeHeads([all[51]], () => bigPush(45, all.slice(52), tip, 'd-feature-deleted'));
    expect(await sweepGh(merged.deps, gh.request)).toMatchObject({ abandoned: 0, recorded: 0 });
    expect(commitActs(merged.enqueued, 'service:github_commit')).toHaveLength(0);
  });

  it('RED control: any listed commit GitHub called not new closes the range minting 0, whichever end of the push was listed', async () => {
    const all = linear(0x50000, 2100);
    const tip = all[all.length - 1];
    const gh = fakeGitHub({ compare: all, tip, heads: [{ ref: 'refs/heads/main', sha: tip }] });
    const cases: Array<[string, string[], (id: string) => boolean]> = [
      // The oldest listed, one commit not new; the 52 beyond descend from the list.
      ['oldest-one', all.slice(0, GITHUB_PUSH_COMMIT_LIST_MAX), (id) => id === all[0]],
      // The newest listed, one commit not new; the 52 beyond are older.
      ['newest-one', all.slice(52), (id) => id === all[1000]],
      // Main fast-forwarded onto an unminted `feature` deleted before the sweep: every listed commit not new.
      ['autodelete-newest', all.slice(52), () => true],
      ['autodelete-oldest', all.slice(0, GITHUB_PUSH_COMMIT_LIST_MAX), () => true],
    ];
    for (const [name, listed, notNew] of cases) {
      const { deps, enqueued, held } = await withIntakeHeads([], () => bigPush(46, listed, tip, `d-${name}`, notNew));
      expect(await sweepGh(deps, gh.request)).toMatchObject({ abandoned: 1, recorded: 0 });
      expect([name, commitActs(enqueued, 'service:github_commit')]).toEqual([name, []]);
      expect(held()[0]).toMatchObject({ state: 'done', last_reason: 'listed_commit_not_new' });
    }
  });

  it('RED control: main fast-forwarded onto an existing 2100-commit branch: no other head means nothing proven old (the head check is what excludes)', async () => {
    const all = linear(0x60000, 2100);
    const tip = all[all.length - 1];
    const candidates = all.slice(0, 52);
    const withFeature = await provenDistinctCommits({
      fullName: 'octocat/repo', branch: 'main', tip, token: 'ghs_installation', candidates,
    }, fakeGitHub({ compare: all, tip, heads: [{ ref: 'refs/heads/main', sha: tip }, { ref: 'refs/heads/feature', sha: tip }] }).request);
    expect(withFeature.status === 'proven' ? withFeature.distinct.size : withFeature).toBe(0);
    const fromIntake = await provenDistinctCommits({
      fullName: 'octocat/repo', branch: 'main', tip, token: 'ghs_installation', candidates, extraHeads: [tip],
    }, fakeGitHub({ compare: all, tip, heads: [{ ref: 'refs/heads/main', sha: tip }] }).request);
    expect(fromIntake.status === 'proven' ? fromIntake.distinct.size : fromIntake).toBe(0);
    const none = await provenDistinctCommits({
      fullName: 'octocat/repo', branch: 'main', tip, token: 'ghs_installation', candidates,
    }, fakeGitHub({ compare: all, tip, heads: [{ ref: 'refs/heads/main', sha: tip }] }).request);
    expect(none.status === 'proven' ? none.distinct.size : none).toBe(52);
  });

  it('a range whose older commits cannot be proven new within the bound (too many heads) is closed, minting nothing', async () => {
    const all = linear(0x70000, 2100);
    const tip = all[all.length - 1];
    const { deps, enqueued, held } = await withIntakeHeads([], () => bigPush(47, all.slice(52), tip, 'd-many'));
    const heads = Array.from({ length: 120 }, (_, i) => ({ ref: `refs/heads/b${i}`, sha: sha(0x80000 + i) }));
    const gh = fakeGitHub({ compare: all, tip, heads });
    expect((await sweepGh(deps, gh.request)).abandoned).toBe(1);
    expect(enqueued).toHaveLength(0);
    expect(held()[0]).toMatchObject({ state: 'done', last_reason: 'distinctness_unprovable:too_many_refs' });
  });

  it('a crash between a range commit\'s ledger claim and its PE is finished on the next read, once (RED: skipping a held claim lost it)', async () => {
    const listed = linear(0x90000, GITHUB_PUSH_COMMIT_LIST_MAX);
    const extra = sha(0x9ffff);
    const { deps, enqueued } = await bigPush(48, listed, extra, 'd-crash');
    const gh = fakeGitHub({ compare: [...listed, extra], tip: extra, heads: [{ ref: 'refs/heads/main', sha: extra }] });
    const env = appEnv();
    const crash = jest.spyOn(peUtils, 'generatePE').mockRejectedValueOnce(new Error('process died'));
    let clock = Date.now();
    clock += 1000;
    expect((await sweepForgePushRanges(deps as never, { nowMs: clock, expanders: ghExpanders(gh.request, env) })).retried).toBe(1);
    crash.mockRestore();
    // The claim stands (this range's own), with no PE behind it.
    expect(await forgeCommitHolderPe(deps.db as never, extra, deliveryHolderKey('github', 'd-crash~range', extra)))
      .toEqual({ held: true, peId: null });
    clock += 2 * 3600 * 1000;
    expect((await sweepForgePushRanges(deps as never, { nowMs: clock, expanders: ghExpanders(gh.request, env) })).recorded).toBe(1);
    expect(commitActs(enqueued, 'service:github_commit')).toEqual([['user_1', extra]]);
    const holder = await forgeCommitHolderPe(deps.db as never, extra, deliveryHolderKey('github', 'd-crash~range', extra));
    expect(holder.peId).toMatch(/^pe_ghr_/);
  });

  it('a held GitHub range without an installation token stays held when GitHub refuses the anonymous read', async () => {
    const { deps, store } = makeWitnessFakeDeps();
    await createServiceInstall(deps.db as never, { user_id: 'user_1', provider: 'github', installation_id: '42' });
    seedOwnerWallet(store, 'wallet_user_1', 'user_1');
    const listed = Array.from({ length: GITHUB_PUSH_COMMIT_LIST_MAX }, (_, i) => ({
      id: sha(0x30000 + i), distinct: true, username: 'stranger', email: 'stranger@example.com',
    }));
    const body = JSON.parse(ghPush({ installation: 42, commits: listed }));
    body.repository.id = 556;
    await deliverGh(deps, JSON.stringify(body), 'd-private');
    const request = async (_m: string, _p: string, token: string) => {
      if (!token) throw Object.assign(new Error('github_pr_api_404'), { status: 404 });
      return { commits: [] };
    };
    const expanders = { github: (d: never, r: ForgePushRangeRecord) => expandHeldGitHubRange(d, r, { request, env: {} }) };
    const swept = await sweepForgePushRanges(deps as never, { nowMs: Date.now() + 1000, expanders: expanders as never });
    expect(swept.retried).toBe(1);
    const held = [...store.get(FORGE_PUSH_RANGES_COLLECTION)!.values()] as unknown as ForgePushRangeRecord[];
    expect(held[0]).toMatchObject({ state: 'pending', last_reason: 'compare_http_404_without_token' });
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
  /** GitLab's default branch, its head, and the history `ref_name` reads (newest first). */
  glDefaultHead: string = sha(900);
  glHistory: string[] = [];
  glOutage = false;
  bbRefs: Array<{ type: string; name: string; target: { hash: string } }> = [];
  readonly bbParents = new Map<string, string[]>();
  bbOutage = false;
  readonly fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const glBase = 'https://gitlab.com/api/v4/projects/100';
    if (url.startsWith(glBase)) {
      const rest = url.slice(glBase.length);
      if (rest === '') return json(200, { id: 100, path_with_namespace: 'group/project', default_branch: 'main' });
      if (rest === '/repository/branches/main') return json(200, { name: 'main', commit: { id: this.glDefaultHead } });
      if (rest.startsWith('/repository/commits?')) {
        if (this.glOutage) return json(503, { message: 'unavailable' });
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        return json(200, this.glHistory.slice((page - 1) * 100, page * 100).map((id) => ({ id, author_email: this.gl.get(id)?.email })));
      }
      const m = /^\/repository\/commits\/([0-9a-f]+)$/.exec(rest);
      if (m) {
        const c = this.gl.get(m[1]);
        return c ? json(200, { id: m[1], author_email: c.email, committed_date: c.date }) : json(404, { message: '404 Commit Not Found' });
      }
      if (rest.startsWith('/events?')) return json(200, new URL(url).searchParams.get('page') === '1' ? this.glEvents : []);
      if (rest.startsWith('/repository/compare?')) {
        if (this.glOutage) return json(503, { message: 'unavailable' });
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
        // Like Bitbucket: a tip or an exclusion it does not have is a 404.
        if ([form.get('include') ?? '', ...form.getAll('exclude')].some((c) => !this.bb.has(c))) return json(404, { type: 'error' });
        const reach = (from: string): Set<string> => {
          const seen = new Set<string>(); const stack = [from];
          while (stack.length) { const c = stack.pop()!; if (seen.has(c)) continue; seen.add(c); stack.push(...(this.bbParents.get(c) ?? [])); }
          return seen;
        };
        const excluded = new Set<string>(); for (const x of form.getAll('exclude')) for (const c of reach(x)) excluded.add(c);
        const values = [...reach(form.get('include') ?? '')].filter((c) => this.bb.has(c) && !excluded.has(c))
          .map((hash) => ({
            hash, date: this.bb.get(hash)!.date, parents: (this.bbParents.get(hash) ?? []).map((p) => ({ hash: p })),
            author: { raw: `A <${this.bb.get(hash)!.email}>`, ...(this.bb.get(hash)!.user ? { user: this.bb.get(hash)!.user } : {}) },
          }));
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
  const exists = forgeConfirmation.bitbucketCommitExists;
  const allExist = forgeConfirmation.bitbucketExclusionsExist;
  spies = [
    jest.spyOn(forgeConfirmation, 'bitbucketExclusionsExist').mockImplementation((repo, tip, set, token) => allExist(repo, tip, set, token, forge.fetch)),
    jest.spyOn(forgeConfirmation, 'bitbucketCommitExists').mockImplementation((repo, commit, token) => exists(repo, commit, token, forge.fetch)),
    jest.spyOn(forgeConfirmation, 'confirmForgeCommits').mockImplementation((repo, commits, token) => confirm(repo, commits, token, forge.fetch)),
    jest.spyOn(forgeConfirmation, 'fetchProviderPushCommits')
      .mockImplementation((repo, from, to, token, _fetch, startPage) => range(repo, from, to, token, forge.fetch, startPage)),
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

  const many = (from: number, count: number) => Array.from({ length: count }, (_, i) => sha(from + i));

  it('a new branch with more than 20 commits is read against the default branch: none is lost', async () => {
    const r = await gitlabRig();
    await proveForgeAccountForTest(r.deps.db, 'gitlab', 'wallet_owner', { accountId: '501', emails: ['owner@example.com'] });
    const all = many(0x100, 25);
    for (const id of all) r.forge.gl.set(id, { email: 'owner@example.com', date: AFTER_REG });
    r.forge.glCompare = all;
    // GitLab lists the 20 newest; `before` is the zero SHA for a new branch.
    await r.deliver(all.slice(5).map((id) => ({ id, email: 'owner@example.com' })), 'd-new-branch',
      { before: '0'.repeat(40), total_commits_count: 25 });
    expect(commitActs(r.enqueued, 'service:gitlab_push').map(([, c]) => c).sort()).toEqual([...all].sort());
  });

  it('a push that created the default branch is read from its own history, page by page', async () => {
    const r = await gitlabRig();
    await proveForgeAccountForTest(r.deps.db, 'gitlab', 'wallet_owner', { accountId: '501', emails: ['owner@example.com'] });
    const all = many(0x300, 130);
    for (const id of all) r.forge.gl.set(id, { email: 'owner@example.com', date: AFTER_REG });
    r.forge.glHistory = [...all].reverse();
    r.forge.glDefaultHead = all[all.length - 1];
    await r.deliver(all.slice(110).map((id) => ({ id, email: 'owner@example.com' })), 'd-initial',
      { before: '0'.repeat(40), total_commits_count: 130 });
    expect(commitActs(r.enqueued, 'service:gitlab_push')).toHaveLength(130);
  });

  it('when GitLab cannot list the rest, the push is kept as a range and read later (RED: before the sweep only the listed 20 minted)', async () => {
    const r = await gitlabRig();
    await proveForgeAccountForTest(r.deps.db, 'gitlab', 'wallet_owner', { accountId: '501', emails: ['owner@example.com'] });
    const all = many(0x500, 24);
    for (const id of all) r.forge.gl.set(id, { email: 'owner@example.com', date: AFTER_REG });
    r.forge.glCompare = all;
    r.forge.glOutage = true;
    const res = await r.deliver(all.slice(4).map((id) => ({ id, email: 'owner@example.com' })), 'd-outage', { total_commits_count: 24 });
    expect(res.body.held).toBe(true);
    expect(commitActs(r.enqueued, 'service:gitlab_push')).toHaveLength(20);
    r.forge.glOutage = false;
    const swept = await sweepForgePushRanges(r.deps as never, { nowMs: Date.now() + 1000 });
    expect(swept).toMatchObject({ done: 1, recorded: 4 });
    expect(commitActs(r.enqueued, 'service:gitlab_push').map(([, c]) => c).sort()).toEqual([...all].sort());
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
  /** The relay's own heads record for the repository (as registration takes it). */
  const snapshot = (heads: string[], atMs = Date.now()) => recordBitbucketRefSnapshot(rig.deps.db as never, {
    projectPath: 'workspace/repo', repoUuid: BB_UUID, heads, source: 'registration_ssh', nowMs: atMs,
  });
  // Each sweep runs two days after the last, past any backoff.
  let clock = Date.now();
  const sweep = () => { clock += 2 * 24 * 3600 * 1000; return sweepForgePushRanges(rig.deps as never, { nowMs: clock }); };
  const change = (branch: string, oldSha: string | null, newSha: string, listed: string[], truncated = false) => ({
    new: { type: 'branch', name: branch, target: { hash: newSha } },
    old: oldSha === null ? null : { type: 'branch', name: branch, target: { hash: oldSha } },
    commits: listed.map((hash) => ({ hash, author: { raw: `A <${forge.bb.get(hash)?.email ?? 'owner@example.com'}>` } })),
    truncated, closed: false,
  });
  return { ...rig, forge, deliver, change, snapshot, sweep };
}

describe('Bitbucket: every commit the push introduced, measured against the heads the relay recorded', () => {
  /** `main` at `head`, whose history is `chain` (oldest first). */
  function history(r: Awaited<ReturnType<typeof bitbucketRig>>, chain: number[], date = AFTER_REG): void {
    chain.forEach((n, i) => {
      r.forge.bb.set(sha(n), { email: 'owner@example.com', date });
      if (i > 0) r.forge.bbParents.set(sha(n), [sha(chain[i - 1])]);
    });
  }
  const ranges = (r: Awaited<ReturnType<typeof bitbucketRig>>) =>
    [...(r.store.get(FORGE_PUSH_RANGES_COLLECTION)?.values() ?? [])] as unknown as ForgePushRangeRecord[];

  it('a push updating two branches mints each branch\'s new commit once (RED: the first branch alone was one)', async () => {
    const r = await bitbucketRig();
    history(r, [20, 21]);
    r.forge.bb.set(sha(22), { email: 'owner@example.com', date: AFTER_REG });
    r.forge.bbParents.set(sha(22), [sha(20)]);
    await r.snapshot([sha(20)]);
    await r.deliver([r.change('main', sha(20), sha(21), [sha(21)]), r.change('dev', sha(20), sha(22), [sha(22)])], 'd1');
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(21)], ['owner-user', sha(22)]]);
  });

  it('RED control: a forged `old: null` replay of main\'s history mints 0; without the relay\'s record it would have minted', async () => {
    const r = await bitbucketRig();
    history(r, [23, 24, 25]);
    await r.snapshot([sha(25)]);
    // The registrant forges a delivery: main "created" (old: null) at an old commit, listing old work.
    const replay = await r.deliver([r.change('main', null, sha(24), [sha(24), sha(23)])], 'd-replay');
    expect(replay.body).toEqual({ dropped: true, reason: 'no_commit_introduced_by_push' });
    // A branch moved onto existing work, listing nothing, introduces nothing either.
    expect((await r.deliver([r.change('release', sha(23), sha(25), [])], 'd-move')).body.reason).toBe('no_commit_introduced_by_push');
    expect(r.enqueued).toHaveLength(0);
    // RED: measured only against what the delivery says (no recorded heads), the same tip "introduces" old work.
    const unguarded = await forgeConfirmation.fetchBitbucketIntroducedCommits(
      { provider: 'bitbucket', installationId: BB_UUID, projectPath: 'workspace/repo' },
      { newSha: sha(24), excludeShas: [] }, null, r.forge.fetch);
    expect(unguarded.status === 'listed' ? unguarded.commits.map((c) => c.sha).sort() : unguarded).toEqual([sha(23), sha(24)]);
  });

  it('a delivery\'s `old` only adds exclusions: naming a branch as "updated" never lets its recorded head back in', async () => {
    const r = await bitbucketRig();
    history(r, [40, 41]);
    r.forge.bb.set(sha(42), { email: 'owner@example.com', date: AFTER_REG });
    r.forge.bbParents.set(sha(42), [sha(41)]);
    await r.snapshot([sha(41)]);
    // A real push 41 -> 42 mints 42 and records 42 as a head.
    await r.deliver([r.change('main', sha(41), sha(42), [sha(42)])], 'd-real');
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(42)]]);
    const heads = await readBitbucketRefHeads(r.deps.db as never, 'workspace/repo', BB_UUID);
    // 41 is an ancestor of the recorded 42: the record keeps only 42.
    expect(heads?.heads).toEqual([sha(42)]);
    // A forged delivery claiming main went from an unrelated commit to 42 mints nothing new.
    expect((await r.deliver([r.change('main', sha(40), sha(42), [sha(42), sha(41)])], 'd-forged')).body.reason)
      .toBe('no_commit_introduced_by_push');
  });

  it('an old-dated commit a push introduces for the first time mints once; a second push of it mints nothing', async () => {
    const r = await bitbucketRig();
    history(r, [26]);
    await r.snapshot([sha(26)]);
    // Committed long before the repository was connected, pushed for the first time now.
    r.forge.bb.set(sha(27), { email: 'owner@example.com', date: BEFORE_REG });
    r.forge.bbParents.set(sha(27), [sha(26)]);
    const first = await r.deliver([r.change('feature', null, sha(27), [sha(27)])], 'd-first');
    expect(first.body.provider_confirmation).toBe('confirmed');
    // Main fast-forwards onto it: 27 is a head the relay recorded, so nothing new is introduced.
    expect((await r.deliver([r.change('main', sha(26), sha(27), [sha(27)])], 'd-ff')).body.reason).toBe('no_commit_introduced_by_push');
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(27)]]);
  });

  it('a repository whose heads the relay has not read earns nothing from a push (RED: with the snapshot the same push mints)', async () => {
    const r = await bitbucketRig();
    history(r, [50, 51]);
    const res = await r.deliver([r.change('main', sha(50), sha(51), [sha(51)])], 'd-nosnap');
    expect(res.body).toEqual({ dropped: true, reason: 'ref_snapshot_missing' });
    expect(r.enqueued).toHaveLength(0);
    expect(ranges(r)).toHaveLength(0);
    await r.snapshot([sha(50)]);
    await r.deliver([r.change('main', sha(50), sha(51), [sha(51)])], 'd-snap');
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(51)]]);
  });

  it('a range kept while the repository had no snapshot is closed for good unless a snapshot predates it (RED: one that does reads it)', async () => {
    const r = await bitbucketRig();
    history(r, [52, 53]);
    const hold = (delivery: string, receivedAt: number) => holdForgePushRange(r.deps.db as never, {
      provider: 'bitbucket', installation_id: BB_UUID, project_path: 'workspace/repo', install_user_id: 'wallet_owner',
      delivery_id: delivery, branch: 'main', tip_sha: sha(53), exclude_shas: [sha(52)], heads_recorded: false,
      pusher: { type: 'user', account_id: '557058:owner', uuid: null, nickname: null }, received_at_ms: receivedAt, reason: 'ref_record_missing',
    });
    await hold('d-old', Date.now() - 60_000);
    await r.snapshot([sha(53)]); // taken after the push: it can no longer tell the push's work apart
    expect((await r.sweep()).abandoned).toBe(1);
    expect(ranges(r)[0]).toMatchObject({ state: 'done', last_reason: 'push_predates_snapshot' });
    expect(r.enqueued).toHaveLength(0);
    // RED: a range that arrived after a snapshot is measured against it.
    r.store.get(BITBUCKET_REF_HEADS_COLLECTION)!.clear();
    await r.snapshot([sha(52)], Date.now() - 120_000);
    await hold('d-new', Date.now() - 60_000);
    await r.sweep();
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(53)]]);
  });

  it('when Bitbucket cannot be asked, the push is kept as a range and read later; nothing mints until then', async () => {
    const r = await bitbucketRig();
    history(r, [28, 29]);
    await r.snapshot([sha(28)]);
    r.forge.bbOutage = true;
    const res = await r.deliver([r.change('main', sha(28), sha(29), [sha(29)])], 'd-outage');
    expect(res.body).toEqual({ held: true, reason: 'push_range_held' });
    expect(r.enqueued).toHaveLength(0);
    expect(ranges(r)[0]).toMatchObject({ heads_recorded: true, exclude_shas: [sha(28)] });
    expect((await r.sweep()).retried).toBe(1);
    r.forge.bbOutage = false;
    expect((await r.sweep()).done).toBe(1);
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(29)]]);
    // Read once: the closed range never records again.
    expect((await r.sweep()).scanned).toBe(0);
  });

  it('RED: a held range whose install was revoked (or changed hands) credits no one', async () => {
    const r = await bitbucketRig();
    history(r, [90, 91]);
    await r.snapshot([sha(90)]);
    r.forge.bbOutage = true;
    await r.deliver([r.change('main', sha(90), sha(91), [sha(91)])], 'd-revoked');
    r.forge.bbOutage = false;
    for (const doc of r.store.get('service_installs')!.values()) doc.revoked_at = Date.now();
    expect((await r.sweep()).abandoned).toBe(1);
    expect(r.enqueued).toHaveLength(0);
    expect(ranges(r)[0]).toMatchObject({ state: 'done', last_reason: 'install_changed' });
  });

  it('a recorded head Bitbucket no longer has (garbage-collected) is dropped, and the push is still measured', async () => {
    const r = await bitbucketRig();
    history(r, [60, 61]);
    await r.snapshot([sha(60), sha(69)]); // 69: a force-pushed-away head Bitbucket has since collected
    await r.deliver([r.change('main', sha(60), sha(61), [sha(61)])], 'd-gc');
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(61)]]);
    const record = await readBitbucketRefHeads(r.deps.db as never, 'workspace/repo', BB_UUID);
    expect(record?.heads).toEqual([sha(61)]);
    expect(record?.covered).toEqual({ [sha(61)]: [sha(60)] });
  });

  it('RED control: a covering head garbage-collected gives its covered heads back — a forged replay of their history mints 0', async () => {
    const r = await bitbucketRig();
    history(r, [100, 101]);
    await r.snapshot([sha(101)]);
    // H (101) -> X (102): the record keeps only X, with H covered under it.
    r.forge.bb.set(sha(102), { email: 'owner@example.com', date: AFTER_REG });
    r.forge.bbParents.set(sha(102), [sha(101)]);
    await r.deliver([r.change('main', sha(101), sha(102), [sha(102)])], 'd-x');
    expect((await readBitbucketRefHeads(r.deps.db as never, 'workspace/repo', BB_UUID))?.heads).toEqual([sha(102)]);
    // X is force-pushed away and Bitbucket collects it.
    r.forge.bb.delete(sha(102));
    r.forge.bbParents.delete(sha(102));
    // A forged delivery "creates" a branch at H, listing H's old history.
    const forged = await r.deliver([r.change('evil', null, sha(101), [sha(101), sha(100)])], 'd-forged');
    expect(forged.body.reason).toBe('no_commit_introduced_by_push');
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(102)]]);
    // H is back in the frontier: coverage re-expressed, never dropped.
    expect((await readBitbucketRefHeads(r.deps.db as never, 'workspace/repo', BB_UUID))?.heads).toEqual([sha(101)]);
  });

  it('RED control: after 10,000 forward pushes on main the record stays small and the next push still mints', async () => {
    const r = await bitbucketRig();
    const base = 0x30000;
    await r.snapshot([sha(base)]);
    // 10,000 pushes on main, each moving it one commit forward, recorded exactly as the push path records them.
    for (let i = 1; i <= 10_000; i += 1) {
      expect(await recordBitbucketPushedHeads(r.deps.db as never, {
        projectPath: 'workspace/repo', repoUuid: BB_UUID, tip: sha(base + i), ancestors: [sha(base + i - 1)],
      })).toBe('recorded');
    }
    const record = await readBitbucketRefHeads(r.deps.db as never, 'workspace/repo', BB_UUID);
    expect(record?.heads).toEqual([sha(base + 10_000)]);
    expect(bitbucketRecordSize(record!)).toBe(1 + BITBUCKET_COVERED_CHAIN_MAX);
    // The next real push mints its one new commit.
    history(r, [base + 10_000, base + 10_001]);
    const res = await r.deliver([r.change('main', sha(base + 10_000), sha(base + 10_001), [sha(base + 10_001)])], 'd-10001');
    expect(res.body.held).toBeUndefined();
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(base + 10_001)]]);
    expect(bitbucketRecordSize((await readBitbucketRefHeads(r.deps.db as never, 'workspace/repo', BB_UUID))!))
      .toBe(1 + BITBUCKET_COVERED_CHAIN_MAX);
  });

  it('a repository with many recorded heads and one garbage-collected still has every later push measured', async () => {
    const r = await bitbucketRig();
    history(r, [200, 201]);
    const others = Array.from({ length: 120 }, (_, i) => sha(0x900 + i));
    for (const head of others) r.forge.bb.set(head, { email: 'owner@example.com', date: AFTER_REG });
    await r.snapshot([sha(200), ...others, sha(0x9ff)]); // 0x9ff: collected since
    await r.deliver([r.change('main', sha(200), sha(201), [sha(201)])], 'd-many');
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(201)]]);
    expect((await readBitbucketRefHeads(r.deps.db as never, 'workspace/repo', BB_UUID))?.heads).not.toContain(sha(0x9ff));
  });

  it('a push of more than five commits is read in full from Bitbucket\'s own graph', async () => {
    const r = await bitbucketRig();
    history(r, [30, 31, 32, 33, 34, 35, 36]);
    await r.snapshot([sha(30)]);
    await r.deliver([r.change('main', sha(30), sha(36), [36, 35, 34, 33, 32].map(sha), true)], 'd-trunc');
    expect(commitActs(r.enqueued, 'service:bitbucket_push').map(([, c]) => c).sort()).toEqual([31, 32, 33, 34, 35, 36].map(sha));
  });

  it('RED control: a nickname proves nothing — a stranger who sets theirs to the victim\'s never earns the victim\'s commit', async () => {
    const r = await bitbucketRig();
    history(r, [70]);
    await r.snapshot([sha(70)]);
    // The install owner proves an account whose nickname they set to the victim's.
    await proveForgeAccountForTest(r.deps.db, 'bitbucket', 'wallet_owner', { accountId: '557058:attacker', username: 'victim-nick' });
    r.forge.bb.set(sha(71), { email: 'victim@example.com', date: AFTER_REG,
      user: { account_id: '557058:victim', uuid: '{11111111-2222-3333-4444-555555555555}', nickname: 'victim-nick' } });
    r.forge.bbParents.set(sha(71), [sha(70)]);
    expect((await r.deliver([r.change('main', sha(70), sha(71), [sha(71)])], 'd-nick')).body.reason).toBe('unmapped_author');
    expect(r.enqueued).toHaveLength(0);
    expect(await identityProvenByWallet(r.deps.db as never, 'bitbucket', 'wallet_owner',
      normalizeAuthorKey({ type: 'username', value: 'victim-nick' })!)).toBe(false);
    // Control: the account Bitbucket resolved the commit to (its permanent id) does credit its prover.
    r.forge.bb.set(sha(72), { email: 'other@example.com', date: AFTER_REG,
      user: { account_id: '557058:owner', uuid: '{66666666-2222-3333-4444-555555555555}', nickname: 'victim-nick' } });
    r.forge.bbParents.set(sha(72), [sha(71)]);
    await r.deliver([r.change('main', sha(71), sha(72), [sha(72)])], 'd-own');
    expect(commitActs(r.enqueued, 'service:bitbucket_push')).toEqual([['owner-user', sha(72)]]);
  });

  it('a held commit another actor\'s device witnessed meanwhile never confirms (RED: without that act it confirms)', async () => {
    const r = await bitbucketRig();
    history(r, [29]);
    const held: ForgeCommitConfirmationRecord = {
      schema_version: 'forge-commit-confirmation/v1', pe_id: 'pe_held', action_type: 'service:bitbucket_push',
      provider: 'bitbucket', installation_id: BB_UUID, project_path: 'workspace/repo', commit_sha: sha(29),
      install_user_id: 'wallet_owner', economic_actor_id: 'owner-user', held_reason: 'unavailable', created_at_ms: Date.now(),
      delivery_id: 'd-held', corroboration_owner_id: 'owner-user', corroboration_state: 'pending', sweep_state: null,
      corroboration_check_due_at_ms: null, delivered_pusher: { account_id: '557058:owner', uuid: null, nickname: null },
      introduced_by_push: true,
    };
    r.store.set('meter_act_keys_v1', r.store.get('meter_act_keys_v1') ?? new Map());
    r.store.get('meter_act_keys_v1')!.set('pe_device_a', makeMeterActKeyDoc({
      peId: 'pe_device_a', actorId: 'person-a', peHash: 'h', actionType: 'coding_session', commitSha: sha(29),
    }) as unknown as Record<string, unknown>);
    expect(await forgeConfirmation.confirmHeldForgeCommit(r.deps.db as never, held, r.forge.fetch))
      .toEqual({ status: 'not_found', reason: 'commit_witnessed_for_another_actor' });
    r.store.get('meter_act_keys_v1')!.delete('pe_device_a');
    expect((await forgeConfirmation.confirmHeldForgeCommit(r.deps.db as never, held, r.forge.fetch)).status).toBe('confirmed');
  });

  it('a push held before deploy (no introduction recorded) stays held, never refused for good', async () => {
    const r = await bitbucketRig();
    history(r, [80]);
    const legacy: ForgeCommitConfirmationRecord = {
      schema_version: 'forge-commit-confirmation/v1', pe_id: 'pe_legacy', action_type: 'service:bitbucket_push',
      provider: 'bitbucket', installation_id: BB_UUID, project_path: 'workspace/repo', commit_sha: sha(80),
      install_user_id: 'wallet_owner', economic_actor_id: 'owner-user', held_reason: 'unavailable', created_at_ms: Date.now(),
      delivery_id: 'd-legacy', corroboration_owner_id: 'owner-user', corroboration_state: 'pending', sweep_state: null,
      corroboration_check_due_at_ms: null, delivered_pusher: { account_id: '557058:owner', uuid: null, nickname: null },
    };
    expect(forgeConfirmation.isConfirmationRecord(legacy, 'pe_legacy')).toBe(true);
    expect(await forgeConfirmation.confirmHeldForgeCommit(r.deps.db as never, legacy, r.forge.fetch))
      .toEqual({ status: 'unavailable', reason: 'introduction_not_recorded' });
    // Control: the same record with the introduction recorded confirms.
    expect((await forgeConfirmation.confirmHeldForgeCommit(r.deps.db as never, { ...legacy, introduced_by_push: true }, r.forge.fetch)).status)
      .toBe('confirmed');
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
    // RED: a GitLab username (changeable, re-takeable) is never a proof key, even on the account that holds it now.
    await proveForgeAccountForTest(db, 'gitlab', 'wallet_c', { accountId: '901', username: 'dev-login' });
    expect(await identityProvenByWallet(db, 'gitlab', 'wallet_c', normalizeAuthorKey({ type: 'username', value: 'dev-login' })!)).toBe(false);
    expect(await identityProvenByWallet(db, 'gitlab', 'wallet_c', normalizeAuthorKey({ type: 'account_id', value: '901' })!)).toBe(true);
    // A signature key has no forge proof at all.
    const key = normalizeAuthorKey({ type: 'signature_key', value: 'ab'.repeat(20) })!;
    await createProvenAuthorMapping(db, {
      provider: 'github', forgeAccountId: '1', sourceOwnerWalletId: 'o', agentWalletId: 'wallet_c', agentId: 'c', agentAddress: '0x3', authorKey: key,
    });
    expect(await identityProvenByWallet(db, 'github', 'wallet_c', key)).toBe(false);
  });
});
