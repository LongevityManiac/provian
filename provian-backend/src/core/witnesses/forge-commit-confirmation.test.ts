import { createProvenAuthorMapping } from './__test-helpers__/prove-identity';
/**
 * Provider confirmation for GitLab and Bitbucket commit witnesses.
 *
 * The rule under test: a GitLab or Bitbucket push mints only after the relay
 * confirms, through the provider's API, that the commit exists in the named
 * repository; until then it records and does not mint; a private repository
 * needs the owner's read token; the token is never echoed or logged; a replay
 * under a fresh delivery id records nothing.
 *
 * The provider is a stand-in at the HTTP level (`FakeProvider.fetch`), driven
 * through the REAL confirmation code (`confirmForgeCommits` with an injected
 * fetch), so every status mapping below is the production mapping. The webhook
 * receivers run for real over the shared forge-witness fake; the accrual call
 * they make is captured and fed to the REAL kernel (`computeRecordSnapshot`),
 * so "held" and "mints" are the kernel's dispositions, not this suite's.
 *
 * RED controls (each a permanent in-suite case, named RED):
 *  - an invented SHA (the provider answers 404) is never stamped verified and
 *    seals `pending_evidence`, never `eligible`;
 *  - a private repository without a token is held and the commit is never asked
 *    about;
 *  - a replay of a recorded delivery under a fresh delivery id records nothing;
 *  - the token appears in no response body and no console line;
 *  - a token sealed to one path never opens for another;
 *  - an unconfirmed delivery claims no commit (its PE is found by no cross-witness
 *    lookup) and corroborates nothing until the provider confirms it;
 *  - a confirmed commit's signal is never dropped: a delivery that recorded no
 *    PE keeps a corroboration-only record the sweep sends once confirmed, and a
 *    signal recorded as due survives a crash before it went out.
 */

import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { createVerifiedAuthorMapping, normalizeAuthorKey } from '../agent-attribution/author-mappings';
import * as forgeConfirmation from './forge-commit-confirmation';
import {
  FORGE_COMMIT_CONFIRMATIONS_COLLECTION,
  INTAKE_PUSH_HEAD_CHECKS,
  confirmForgeCommits,
  openForgeReadToken,
  sealForgeReadToken,
  type ForgeRepoRef,
} from './forge-commit-confirmation';
import { handleGitLabWebhook } from './gitlab-webhook';
import { FORGE_COMMIT_LEDGER_COLLECTION } from './forge-commit-ledger';
import { recordBitbucketRefSnapshot } from './bitbucket-ref-heads';
import { FORGE_PUSH_RANGES_COLLECTION } from './forge-push-ranges';
import { handleBitbucketWebhook } from './bitbucket-webhook';
import { createServiceInstall } from './service-installs';
import { setInstallReadToken } from './forge-read-access';
import { makeWitnessFakeDeps } from './__test-helpers__/witness-fake-deps';
import { makeMeterActKeyDoc } from '../../__test-helpers__/pe-doc-fixtures';
import {
  emitConfirmedForgeCorroborations,
  markForgeSignalPending,
  sweepForgeCorroborationRecords,
} from './forge-commit-corroboration';
import type { ForgeCommitConfirmationRecord } from './forge-commit-confirmation';
import { extractBitbucketAuthorKeyCandidates } from '../agent-attribution/author-mappings';
import * as corroborationSchedule from './forge-commit-corroboration';
import { computeRecordSnapshot } from '../pvt/policy/monetary-accounting';
import { materializeProposedMonetaryPolicy } from '../pvt/policy/runtime-monetary-policy';

const GL_SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const GL_PARENT = '1111111111111111111111111111111111111111';
const INVENTED = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const BB_SHA = 'abc123abc123abc123abc123abc123abc123abc1';
const BB_UUID = '{a1b2c3d4-1111-2222-3333-444455556666}';
const BB_UUID_NORM = 'a1b2c3d4-1111-2222-3333-444455556666';
const READ_TOKEN = 'glpat-READONLYtoken-0123456789';

const GL_REPO: ForgeRepoRef = { provider: 'gitlab', installationId: '100', projectPath: 'group/project' };
const BB_REPO: ForgeRepoRef = { provider: 'bitbucket', installationId: BB_UUID_NORM, projectPath: 'workspace/repo' };

/** A provider at the HTTP level: one GitLab project and one Bitbucket repository. */
class FakeProvider {
  readonly calls: Array<{ url: string; headers: Record<string, string> }> = [];
  glPrivate = false;
  bbPrivate = false;
  token: string | null = null;
  outage = false;
  readonly glCommits = new Set<string>([GL_SHA, GL_PARENT]);
  readonly bbCommits = new Set<string>([BB_SHA]);
  /** The author email GitLab's commit record carries for each commit. */
  readonly glAuthor = new Map<string, string>();
  /** GitLab push events: (commit_to, pusher, when; default the test's delivery day). */
  glPushEvents: Array<{ commitTo: string | null; id: number; username: string; atMs?: number; action?: string; refType?: string }> = [];
  /** Commits each pushed head contains besides itself (GitLab's history, for merge_base). */
  readonly glContains = new Map<string, Set<string>>();
  /** Heads GitLab can no longer answer about (removed by a force push). */
  readonly glGoneHeads = new Set<string>();
  /** Heads whose merge-base read GitLab answers with a 404 that is not "no merge base" (access changed). */
  readonly glHiddenHeads = new Set<string>();
  /** Heads that share no history with any other commit here (an orphan branch). */
  readonly glUnrelatedHeads = new Set<string>();
  /** When GitLab records each commit as made (default the day before the delivery). */
  readonly glCommittedAt = new Map<string, string | null>();
  /** GitLab accounts its directory lists as people. */
  readonly glHumans = new Set<string>(['pusher-person']);
  /** GitLab merge requests by iid. */
  readonly glMergeRequests = new Map<number, { state: string; merge_commit_sha: string; author: { id: number; username: string } }>();
  /** Bitbucket's commit author record per commit (`raw`, optional linked `user`). */
  readonly bbAuthor = new Map<string, Record<string, unknown>>();
  /** When Bitbucket records each commit as made (default two days before the delivery; null: no date). */
  readonly bbCommittedAt = new Map<string, string | null>();
  /** Bitbucket's branches and tags (`/refs`). */
  bbRefs: Array<{ type: string; name: string; target: { hash: string } }> = [];
  /** Bitbucket's commit graph for introduction reads: each commit's parents. */
  readonly bbParents = new Map<string, string[]>();
  /** Bitbucket pull requests by id. */
  readonly bbPullRequests = new Map<number, Record<string, unknown>>();
  /** Answer the repository with another path (a renamed project, or a mismatch). */
  glAnswerPath = 'group/project';

  readonly fetch = (async (input: unknown, init?: { headers?: Record<string, string>; body?: unknown }) => {
    const url = String(input);
    const headers = { ...(init?.headers ?? {}) };
    this.calls.push({ url, headers });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
      status, headers: { 'content-type': 'application/json' },
    });
    if (this.outage) return json(503, { message: 'unavailable' });
    if (url.startsWith('https://gitlab.com/api/v4/projects/100')) {
      if (this.glPrivate && headers['PRIVATE-TOKEN'] !== this.token) return json(404, { message: '404 Project Not Found' });
      const rest = url.slice('https://gitlab.com/api/v4/projects/100'.length);
      if (rest === '') return json(200, { id: 100, path_with_namespace: this.glAnswerPath });
      const m = /^\/repository\/commits\/(.+)$/.exec(rest);
      if (m && this.glCommits.has(m[1])) {
        const committed = this.glCommittedAt.has(m[1]) ? this.glCommittedAt.get(m[1]) : '2026-11-30T12:00:00.000Z';
        return json(200, {
          id: m[1], short_id: m[1].slice(0, 8), author_email: this.glAuthor.get(m[1]) ?? 'author@example.com',
          ...(committed === null ? {} : { committed_date: committed }),
        });
      }
      if (rest.startsWith('/events?')) {
        const query = new URL(url).searchParams;
        const page = Number(query.get('page'));
        // `glPushEvents` is in push order; GitLab answers newest first unless asked `sort=asc`.
        // `after` and `before` are exclusive dates, as GitLab applies them.
        const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
        const after = query.get('after');
        const before = query.get('before');
        const inWindow = this.glPushEvents.filter((e) => {
          const d = day(e.atMs ?? Date.UTC(2026, 11, 1, 12));
          return (after === null || d > after) && (before === null || d < before);
        });
        const ordered = query.get('sort') === 'asc' ? inWindow : [...inWindow].reverse();
        const rows = ordered.map((e) => ({
          action_name: 'pushed to', author_id: e.id, author_username: e.username,
          created_at: new Date(e.atMs ?? Date.UTC(2026, 11, 1, 12)).toISOString(),
          // GitLab records one push of many refs as a single event with no head.
          push_data: e.commitTo === null
            ? { ...(e.action ? { action: e.action } : { ref_count: 4 }), commit_to: null }
            : { action: e.action ?? 'pushed', commit_to: e.commitTo, ref_type: e.refType ?? 'branch' },
        }));
        return json(200, rows.slice((page - 1) * 100, page * 100));
      }
      if (rest.startsWith('/repository/merge_base?')) {
        const [a, b] = new URL(url).searchParams.getAll('refs[]');
        if (this.glGoneHeads.has(b)) return json(400, { message: '400 Bad request - Unknown ref' });
        if (this.glUnrelatedHeads.has(b)) return json(404, { message: '404 Merge Base Not Found' });
        if (this.glHiddenHeads.has(b)) return json(404, { message: '404 Project Not Found' });
        const contains = a === b || (this.glContains.get(b)?.has(a) ?? false);
        return json(200, { id: contains ? a : GL_PARENT });
      }
      const mr = /^\/merge_requests\/(\d+)$/.exec(rest);
      if (mr) {
        const found = this.glMergeRequests.get(Number(mr[1]));
        return found ? json(200, found) : json(404, { message: '404 Not found' });
      }
      return json(404, { message: '404 Commit Not Found' });
    }
    if (url.startsWith('https://gitlab.com/api/v4/users?')) {
      const username = new URL(url).searchParams.get('username') ?? '';
      const ids: Record<string, number> = { 'pusher-person': 501, 'project_bot_1': 502 };
      return json(200, this.glHumans.has(username) ? [{ id: ids[username], username }] : []);
    }
    if (url.startsWith('https://api.bitbucket.org/2.0/repositories/workspace/repo')) {
      const auth = headers.Authorization ?? null;
      if (this.bbPrivate && auth !== `Bearer ${this.token}`) return json(403, { type: 'error' });
      const rest = url.slice('https://api.bitbucket.org/2.0/repositories/workspace/repo'.length);
      if (rest === '') return json(200, { uuid: BB_UUID, full_name: 'workspace/repo' });
      if (rest.startsWith('/refs?')) return json(200, { values: this.bbRefs });
      if (rest.startsWith('/commits?') && init?.body !== undefined) {
        // Bitbucket's graph here: each commit stands alone unless `bbParents` names its parents.
        const form = new URLSearchParams(String(init.body));
        // Like Bitbucket, a tip it does not have is a 404, never an empty list.
        if (!this.bbCommits.has(form.get('include') ?? '')) return json(404, { type: 'error' });
        const reach = (from: string): Set<string> => {
          const seen = new Set<string>(); const stack = [from];
          while (stack.length) { const c = stack.pop()!; if (seen.has(c)) continue; seen.add(c); stack.push(...(this.bbParents.get(c) ?? [])); }
          return seen;
        };
        const excluded = new Set<string>(); for (const x of form.getAll('exclude')) for (const c of reach(x)) excluded.add(c);
        const values = [...reach(form.get('include') ?? '')].filter((c) => this.bbCommits.has(c) && !excluded.has(c))
          .map((hash) => ({ hash, author: this.bbAuthor.get(hash) ?? { raw: 'A <author@example.com>' } }));
        return json(200, { values });
      }
      const m = /^\/commit\/(.+)$/.exec(rest);
      if (m && this.bbCommits.has(m[1])) {
        const date = this.bbCommittedAt.has(m[1]) ? this.bbCommittedAt.get(m[1]) : '2026-11-30T12:00:00.000Z';
        return json(200, {
          hash: m[1], author: this.bbAuthor.get(m[1]) ?? { raw: 'A <author@example.com>' },
          ...(date === null ? {} : { date }),
        });
      }
      const pr = /^\/pullrequests\/(\d+)$/.exec(rest);
      if (pr) {
        const found = this.bbPullRequests.get(Number(pr[1]));
        return found ? json(200, found) : json(404, { type: 'error' });
      }
      return json(404, { type: 'error' });
    }
    return json(599, { message: 'unexpected host' });
  }) as unknown as typeof fetch;
}

/** An authorship check that accepts whatever author the provider records: for the existence cases only. */
const ANY_AUTHOR: forgeConfirmation.ForgeAuthorshipCheck = {
  // Existence only: the push is taken as having introduced the commit (Bitbucket's introduction
  // is its own suite, forge-commit-once.test.ts).
  subject: { kind: 'push', receivedAtMs: Date.UTC(2026, 11, 1), introducedByPush: true },
  accepts: async () => true,
};

// =============================================================================
// confirmForgeCommits — the production status mapping, over HTTP
// =============================================================================

describe('confirmForgeCommits', () => {
  it('a public GitLab project with the commit confirms, asking only gitlab.com, with no credential', async () => {
    const provider = new FakeProvider();
    const answer = await confirmForgeCommits(GL_REPO, { required: [GL_SHA], optional: [GL_PARENT], author: ANY_AUTHOR }, null, provider.fetch);
    expect(answer).toEqual({ status: 'confirmed', optionalConfirmed: [GL_PARENT] });
    expect(provider.calls.length).toBeGreaterThan(0);
    for (const call of provider.calls) {
      expect(call.url.startsWith('https://gitlab.com/api/v4/projects/100')).toBe(true);
      expect(call.headers['PRIVATE-TOKEN']).toBeUndefined();
    }
  });

  it('RED: an invented SHA in a readable project is a definitive not_found', async () => {
    const provider = new FakeProvider();
    const answer = await confirmForgeCommits(GL_REPO, { required: [INVENTED], author: ANY_AUTHOR }, null, provider.fetch);
    expect(answer.status).toBe('not_found');
  });

  it('RED: a branch name or abbreviated SHA is never asked about (the commit endpoint resolves both)', async () => {
    const provider = new FakeProvider();
    for (const claimed of ['main', GL_SHA.slice(0, 8), `${GL_SHA}/../x`]) {
      const answer = await confirmForgeCommits(GL_REPO, { required: [claimed], author: ANY_AUTHOR }, null, provider.fetch);
      expect(answer.status).toBe('not_found');
    }
    expect(provider.calls).toEqual([]);
  });

  it('RED: a commit answer naming another SHA is not a confirmation', async () => {
    const provider = new FakeProvider();
    const lying = (async (input: unknown, init?: unknown) => {
      const url = String(input);
      if (url.includes('/repository/commits/')) {
        return new Response(JSON.stringify({ id: GL_PARENT }), { status: 200 });
      }
      return provider.fetch(input as string, init as RequestInit);
    }) as unknown as typeof fetch;
    expect((await confirmForgeCommits(GL_REPO, { required: [GL_SHA], author: ANY_AUTHOR }, null, lying)).status).toBe('not_found');
  });

  it('RED: a private project without a token is access_required, and the commit is never asked about', async () => {
    const provider = new FakeProvider();
    provider.glPrivate = true;
    provider.token = READ_TOKEN;
    const answer = await confirmForgeCommits(GL_REPO, { required: [INVENTED], author: ANY_AUTHOR }, null, provider.fetch);
    expect(answer.status).toBe('access_required');
    expect(provider.calls.some((c) => c.url.includes('/repository/commits/'))).toBe(false);
  });

  it('a private project with the owner\'s token confirms, sending the token only in PRIVATE-TOKEN', async () => {
    const provider = new FakeProvider();
    provider.glPrivate = true;
    provider.token = READ_TOKEN;
    const answer = await confirmForgeCommits(GL_REPO, { required: [GL_SHA], author: ANY_AUTHOR }, READ_TOKEN, provider.fetch);
    expect(answer.status).toBe('confirmed');
    for (const call of provider.calls) {
      expect(call.headers['PRIVATE-TOKEN']).toBe(READ_TOKEN);
      expect(call.url).not.toContain(READ_TOKEN);
    }
  });

  it('an outage is unavailable, never not_found', async () => {
    const provider = new FakeProvider();
    provider.outage = true;
    expect((await confirmForgeCommits(GL_REPO, { required: [GL_SHA], author: ANY_AUTHOR }, null, provider.fetch)).status).toBe('unavailable');
    const throwing = (async () => { throw new Error('ECONNRESET'); }) as unknown as typeof fetch;
    expect((await confirmForgeCommits(GL_REPO, { required: [GL_SHA], author: ANY_AUTHOR }, null, throwing)).status).toBe('unavailable');
  });

  it('RED: a project answer naming another path holds (unavailable), it never confirms', async () => {
    const provider = new FakeProvider();
    provider.glAnswerPath = 'someone/else';
    expect((await confirmForgeCommits(GL_REPO, { required: [GL_SHA], author: ANY_AUTHOR }, null, provider.fetch)).status).toBe('unavailable');
  });

  it('Bitbucket: public confirms; private needs the token as Bearer; username:password goes as Basic', async () => {
    const provider = new FakeProvider();
    expect((await confirmForgeCommits(BB_REPO, { required: [BB_SHA], author: ANY_AUTHOR }, null, provider.fetch)).status).toBe('confirmed');
    expect((await confirmForgeCommits(BB_REPO, { required: [INVENTED], author: ANY_AUTHOR }, null, provider.fetch)).status).toBe('not_found');
    provider.bbPrivate = true;
    provider.token = 'bb-repo-access-token-xyz';
    expect((await confirmForgeCommits(BB_REPO, { required: [BB_SHA], author: ANY_AUTHOR }, null, provider.fetch)).status).toBe('access_required');
    expect((await confirmForgeCommits(BB_REPO, { required: [BB_SHA], author: ANY_AUTHOR }, provider.token, provider.fetch)).status).toBe('confirmed');
    for (const call of provider.calls) expect(call.url.startsWith('https://api.bitbucket.org/2.0/repositories/workspace/repo')).toBe(true);
    provider.calls.length = 0;
    await confirmForgeCommits(BB_REPO, { required: [BB_SHA], author: ANY_AUTHOR }, 'someone:app-password', provider.fetch);
    expect(provider.calls[0].headers.Authorization).toBe(`Basic ${Buffer.from('someone:app-password').toString('base64')}`);
  });
});

describe('read token sealing', () => {
  it('round-trips for its own provider and path only', () => {
    const sealed = sealForgeReadToken('gitlab', 'group/project', READ_TOKEN);
    expect(sealed).not.toContain(READ_TOKEN);
    expect(openForgeReadToken('gitlab', 'group/project', sealed)).toBe(READ_TOKEN);
  });

  it('RED: a token sealed to one path never opens for another path or provider, and tampering opens nothing', () => {
    const sealed = sealForgeReadToken('gitlab', 'group/project', READ_TOKEN);
    expect(openForgeReadToken('gitlab', 'attacker/project', sealed)).toBeNull();
    expect(openForgeReadToken('bitbucket', 'group/project', sealed)).toBeNull();
    const bytes = Buffer.from(sealed.slice(3), 'base64');
    bytes[14] ^= 0xff;
    expect(openForgeReadToken('gitlab', 'group/project', `v1.${bytes.toString('base64')}`)).toBeNull();
    expect(openForgeReadToken('gitlab', 'group/project', null)).toBeNull();
  });
});

// =============================================================================
// The webhook receivers, end to end over the real confirmation code
// =============================================================================

const POLICY = materializeProposedMonetaryPolicy(0);
const PROVEN_GL = { method: 'deploy_key', key_fingerprint: 'SHA256:' + 'A'.repeat(43), verified_at: 1, project_path: 'group/project' } as const;
const PROVEN_BB = { method: 'deploy_key', key_fingerprint: 'SHA256:' + 'B'.repeat(43), verified_at: 1, project_path: 'workspace/repo' } as const;
const GL_CONFIG = { enabled: true, webhookSecret: 'gitlab-secret-token-at-least-32-characters-long', baseUrl: null };
const BB_CONFIG = { enabled: true, webhookSecret: 'bitbucket-secret-at-least-32-characters-long!!', baseUrl: null };

interface Rig {
  deps: any;
  store: Map<string, Map<string, Record<string, unknown>>>;
  accruals: Array<Record<string, unknown>>;
  provider: FakeProvider;
}

const realConfirm = forgeConfirmation.confirmForgeCommits;
const realIntroduced = forgeConfirmation.fetchBitbucketIntroducedCommits;
const realExists = forgeConfirmation.bitbucketCommitExists;
const realAllExist = forgeConfirmation.bitbucketExclusionsExist;
let allExistSpy: jest.SpiedFunction<typeof forgeConfirmation.bitbucketExclusionsExist> | null = null;
let confirmSpy: jest.SpiedFunction<typeof forgeConfirmation.confirmForgeCommits> | null = null;
let introducedSpy: jest.SpiedFunction<typeof forgeConfirmation.fetchBitbucketIntroducedCommits> | null = null;
let existsSpy: jest.SpiedFunction<typeof forgeConfirmation.bitbucketCommitExists> | null = null;

function rig(): Rig {
  const { deps, store } = makeWitnessFakeDeps();
  const accruals: Array<Record<string, unknown>> = [];
  const record = deps.recordPEAccrual;
  deps.recordPEAccrual = async (params: Record<string, unknown>) => {
    accruals.push(params);
    return record(params);
  };
  const provider = new FakeProvider();
  confirmSpy = jest.spyOn(forgeConfirmation, 'confirmForgeCommits')
    .mockImplementation((repo, commits, token) => realConfirm(repo, commits, token, provider.fetch));
  introducedSpy = jest.spyOn(forgeConfirmation, 'fetchBitbucketIntroducedCommits')
    .mockImplementation((repo, introduction, token) => realIntroduced(repo, introduction, token, provider.fetch));
  existsSpy = jest.spyOn(forgeConfirmation, 'bitbucketCommitExists')
    .mockImplementation((repo, commit, token) => realExists(repo, commit, token, provider.fetch));
  allExistSpy = jest.spyOn(forgeConfirmation, 'bitbucketExclusionsExist')
    .mockImplementation((repo, tip, set, token) => realAllExist(repo, tip, set, token, provider.fetch));
  return { deps, store, accruals, provider };
}

afterEach(() => {
  confirmSpy?.mockRestore();
  confirmSpy = null;
  introducedSpy?.mockRestore();
  introducedSpy = null;
  existsSpy?.mockRestore();
  existsSpy = null;
  allExistSpy?.mockRestore();
  allExistSpy = null;
});

/** The kernel's disposition for the accrual a receiver made (as pvt-accrual derives evidence state). */
function kernelDisposition(params: Record<string, unknown>): { disposition: string; points: string } {
  const verified = params.economicEvidenceState === 'verified';
  const snapshot = computeRecordSnapshot(POLICY, {
    peId: String(params.peId),
    economicActorId: String(params.userId),
    actionType: String(params.actionType),
    recordedAtMs: Number(params.timestamp),
    occurrenceOrdinal: 1,
    dailyOrdinal: 1,
    exactDuplicate: false,
    uniqueArtifact: false,
    attestationTier: 'software',
    linkageState: 'unlinked',
    evidenceState: verified ? 'verified' : 'pending',
    canonicalEventId: (params.economicCanonicalEventId as string | null | undefined)
      ?? (verified ? String(params.commitSha) : null),
    selfReferencing: false,
    sharedBeneficialOwnership: false,
    pairChurnDetected: false,
    sessionLineageId: null,
    genesisReservation: null,
    beneficiaryAgentShareBps: 10_000,
    operationalDispositionOverride: null,
  });
  return { disposition: snapshot.mintDisposition, points: snapshot.recordPointsAtomic };
}

/** When the fixture installs were registered: before every fixture commit and push. */
const REGISTERED_AT = Date.UTC(2026, 10, 1);

/** Record the rig's installs as registered at `atMs` (the fixtures' commits are dated late November). */
function registerInstallsAt(r: Rig, atMs = REGISTERED_AT): void {
  for (const doc of r.store.get('service_installs')?.values() ?? []) doc.installed_at = atMs;
}

async function gitlabInstall(r: Rig): Promise<string> {
  const { doc } = await createServiceInstall(r.deps.db, {
    user_id: 'owner_wallet', provider: 'gitlab', installation_id: '100', control_proof: PROVEN_GL,
  });
  registerInstallsAt(r);
  await createProvenAuthorMapping(r.deps.db, {
    provider: 'gitlab', forgeAccountId: 'group/project', sourceOwnerWalletId: 'owner_wallet',
    agentWalletId: 'agent_wallet', agentId: 'agent_1', agentAddress: '0x1',
    authorKey: normalizeAuthorKey({ type: 'email', value: 'author@example.com' })!,
  });
  return doc.webhook_secret as string;
}

function glPush(sha: string, before?: string): string {
  return JSON.stringify({
    object_kind: 'push',
    after: sha,
    ...(before ? { before } : {}),
    ref: 'refs/heads/main',
    project: { id: 100, path_with_namespace: 'group/project' },
    commits: [{ id: sha, added: ['x.ts'], removed: [], modified: [], author: { email: 'author@example.com' } }],
  });
}

async function deliverGl(r: Rig, secret: string, rawBody: string, deliveryId: string) {
  return handleGitLabWebhook(r.deps, {
    rawBody, tokenHeader: secret, eventType: 'Push Hook', deliveryId, config: GL_CONFIG,
  });
}

function confirmationRecord(r: Rig, peId: string): Record<string, unknown> | undefined {
  return r.store.get(FORGE_COMMIT_CONFIRMATIONS_COLLECTION)?.get(peId);
}

describe('GitLab receiver: mints only after GitLab confirms the commit', () => {
  it('RED: a delivery naming a mapped author for a commit GitLab records as someone else\'s never mints', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    // The body says author@example.com (mapped to agent_1); GitLab's own record says otherwise.
    r.provider.glAuthor.set(GL_SHA, 'original-author@example.com');
    const res = await deliverGl(r, secret, glPush(GL_SHA, GL_PARENT), 'forged-1');
    expect(res.body.provider_confirmation).toBe('pending');
    expect(r.accruals).toHaveLength(1);
    expect(r.accruals[0].economicEvidenceState).not.toBe('verified');
    expect(kernelDisposition(r.accruals[0]).disposition).not.toBe('eligible');
    // Control: the same delivery for a commit GitLab records as agent_1's mints.
    const r2 = rig();
    const secret2 = await gitlabInstall(r2);
    const ok = await deliverGl(r2, secret2, glPush(GL_SHA, GL_PARENT), 'real-1');
    expect(ok.body.provider_confirmation).toBe('confirmed');
    expect(kernelDisposition(r2.accruals[0]).disposition).toBe('eligible');
  });

  it('a confirmed commit is stamped verified and the kernel seals it eligible', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    const res = await deliverGl(r, secret, glPush(GL_SHA, GL_PARENT), 'd1');
    expect(res.status).toBe(200);
    expect(res.body.provider_confirmation).toBe('confirmed');
    expect(r.accruals).toHaveLength(1);
    expect(r.accruals[0].economicEvidenceState).toBe('verified');
    expect(kernelDisposition(r.accruals[0]).disposition).toBe('eligible');
    expect(confirmationRecord(r, String(res.body.pe_id))).toBeUndefined();
    // The parent GitLab confirmed too stays as an origin.
    const origins = (r.accruals[0].inputOrigins ?? []) as Array<{ origin_identifier: string }>;
    expect(origins.map((o) => o.origin_identifier)).toContain(`commit:${GL_PARENT}`);
  });

  it('RED: an invented SHA (GitLab answers 404) is never verified — the kernel seals pending_evidence, bound to that commit', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    const res = await deliverGl(r, secret, glPush(INVENTED), 'd1');
    expect(res.status).toBe(200);
    expect(res.body.provider_confirmation).toBe('pending');
    expect(r.accruals).toHaveLength(1);
    expect(r.accruals[0].economicEvidenceState).toBeUndefined();
    expect(r.accruals[0].economicCanonicalEventId).toBe(INVENTED);
    const sealed = kernelDisposition(r.accruals[0]);
    expect(sealed.disposition).toBe('pending_evidence');
    // The held value is the same value a confirmed commit seals — released later, never repriced.
    expect(sealed.points).toBe(kernelDisposition({ ...r.accruals[0], economicEvidenceState: 'verified' }).points);
    expect(confirmationRecord(r, String(res.body.pe_id))).toMatchObject({
      provider: 'gitlab', installation_id: '100', project_path: 'group/project',
      commit_sha: INVENTED, economic_actor_id: 'agent_1', install_user_id: 'owner_wallet', held_reason: 'not_found',
    });
  });

  it('an outage records and holds; the parent origin is not kept', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    r.provider.outage = true;
    const res = await deliverGl(r, secret, glPush(GL_SHA, GL_PARENT), 'd1');
    expect(res.body.provider_confirmation).toBe('pending');
    expect(kernelDisposition(r.accruals[0]).disposition).toBe('pending_evidence');
    expect(confirmationRecord(r, String(res.body.pe_id))?.held_reason).toBe('unavailable');
    const origins = (r.accruals[0].inputOrigins ?? []) as Array<{ origin_identifier: string }>;
    expect(origins.some((o) => o.origin_identifier.startsWith('commit:'))).toBe(false);
  });

  it('RED: a private project without a token is held, and the commit is never asked about', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    r.provider.glPrivate = true;
    r.provider.token = READ_TOKEN;
    const res = await deliverGl(r, secret, glPush(GL_SHA), 'd1');
    expect(res.body.provider_confirmation).toBe('pending');
    expect(kernelDisposition(r.accruals[0]).disposition).toBe('pending_evidence');
    expect(confirmationRecord(r, String(res.body.pe_id))?.held_reason).toBe('access_required');
    expect(r.provider.calls.some((c) => c.url.includes('/repository/commits/'))).toBe(false);
  });

  it('a private project with the owner\'s read token confirms and mints; the token is in no answer and no log line', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    r.provider.glPrivate = true;
    r.provider.token = READ_TOKEN;
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
      }));
    try {
      // The owner's own personal token also proves whose account it is.
      const proveIdentity = jest.fn(async (_db: unknown, _params: { walletId: string; token: unknown }) =>
        ({ ok: true as const, identity: { provider: 'gitlab' as const, account_id: '501', uuid: null, username: 'owner', verified_emails: [] } }));
      const set = await setInstallReadToken(r.deps.db, {
        userId: 'owner_wallet', provider: 'gitlab', installationId: '100', token: READ_TOKEN, nowMs: 1,
        probe: (repo, token) => forgeConfirmation.probeForgeRepo(repo, token, r.provider.fetch),
        proveIdentity,
      });
      expect(set).toEqual({ status: 200, body: { read_token_set: true, installation_id: '100', identity_proven: true } });
      expect(proveIdentity).toHaveBeenCalledWith(r.deps.db, expect.objectContaining({ walletId: 'owner_wallet', token: READ_TOKEN }));
      const stored = [...r.store.get('service_installs')!.values()].find((row) => row.provider === 'gitlab')!;
      expect(typeof stored.read_token_sealed).toBe('string');
      expect(JSON.stringify(stored)).not.toContain(READ_TOKEN);

      const res = await deliverGl(r, secret, glPush(GL_SHA), 'd1');
      expect(res.body.provider_confirmation).toBe('confirmed');
      expect(kernelDisposition(r.accruals[0]).disposition).toBe('eligible');
      expect(r.provider.calls.every((c) => c.headers['PRIVATE-TOKEN'] === READ_TOKEN)).toBe(true);
      expect(JSON.stringify(set.body)).not.toContain(READ_TOKEN);
      expect(JSON.stringify(res.body)).not.toContain(READ_TOKEN);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(logged.join('\n')).not.toContain(READ_TOKEN);
  });

  it('RED: a token GitLab rejects is refused and never stored', async () => {
    const r = rig();
    await gitlabInstall(r);
    r.provider.glPrivate = true;
    r.provider.token = READ_TOKEN;
    const set = await setInstallReadToken(r.deps.db, {
      userId: 'owner_wallet', provider: 'gitlab', installationId: '100', token: 'glpat-wrong-token-000000', nowMs: 1,
      probe: (repo, token) => forgeConfirmation.probeForgeRepo(repo, token, r.provider.fetch),
    });
    expect(set).toEqual({ status: 400, body: { error: 'read_token_rejected' } });
    const stored = [...r.store.get('service_installs')!.values()].find((row) => row.provider === 'gitlab')!;
    expect(stored.read_token_sealed ?? null).toBeNull();
    // Another wallet cannot set a token on this install at all.
    const foreign = await setInstallReadToken(r.deps.db, {
      userId: 'someone_else', provider: 'gitlab', installationId: '100', token: READ_TOKEN, nowMs: 1,
      probe: (repo, token) => forgeConfirmation.probeForgeRepo(repo, token, r.provider.fetch),
    });
    expect(foreign.status).toBe(404);
  });

  it('RED: a replay of a recorded delivery under a fresh delivery id records nothing', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    const body = glPush(GL_SHA);
    const first = await deliverGl(r, secret, body, 'd1');
    expect(first.body.pe_id).toBeDefined();
    const replay = await deliverGl(r, secret, body, 'd2-fresh-uuid');
    expect(replay.body).toEqual({ idempotent: true, reason: 'commit_event_already_recorded' });
    expect(r.accruals).toHaveLength(1);
    // Two guards stop it. Without the replay record, the commit's one forge witness still holds it.
    const deliveries = r.store.get('witness_webhook_deliveries')!;
    const eventKey = [...deliveries.keys()].find((k) => k.startsWith('gitlab_event_'))!;
    deliveries.delete(eventKey);
    const ledgerOnly = await deliverGl(r, secret, body, 'd3-fresh-uuid');
    expect(ledgerOnly.body).toEqual({ dropped: true, reason: 'commit_already_witnessed' });
    expect(r.accruals).toHaveLength(1);
    // RED: with neither record the replay would record a second PE.
    deliveries.delete([...deliveries.keys()].find((k) => k.startsWith('gitlab_event_'))!);
    r.store.get(FORGE_COMMIT_LEDGER_COLLECTION)!.clear();
    const unguarded = await deliverGl(r, secret, body, 'd4-fresh-uuid');
    expect(unguarded.body.pe_id).toBeDefined();
    expect(r.accruals).toHaveLength(2);
  });
});

describe('Bitbucket receiver: mints only after Bitbucket confirms the commit', () => {
  async function bitbucketInstall(r: Rig): Promise<string> {
    const { doc } = await createServiceInstall(r.deps.db, {
      user_id: 'owner_wallet', provider: 'bitbucket', installation_id: BB_UUID_NORM, control_proof: PROVEN_BB,
    });
    registerInstallsAt(r);
    await createProvenAuthorMapping(r.deps.db, {
      provider: 'bitbucket', forgeAccountId: 'workspace/repo', sourceOwnerWalletId: 'owner_wallet',
      agentWalletId: 'agent_wallet', agentId: 'agent_1', agentAddress: '0x1',
      authorKey: normalizeAuthorKey({ type: 'email', value: 'author@example.com' })!,
    });
    // The relay's own record of the repository's heads (taken at registration).
    await recordBitbucketRefSnapshot(r.deps.db, {
      projectPath: 'workspace/repo', repoUuid: BB_UUID_NORM, heads: ['2'.repeat(40)], source: 'registration_ssh',
    });
    return doc.webhook_secret as string;
  }
  function bbPush(sha: string): string {
    return JSON.stringify({
      repository: { uuid: BB_UUID, full_name: 'workspace/repo' },
      actor: { type: 'user', account_id: '1' },
      push: { changes: [{
        new: { type: 'branch', name: 'main', target: { hash: sha, author: { raw: 'A <author@example.com>' } } },
        old: { type: 'branch', name: 'main', target: { hash: '2'.repeat(40) } },
        commits: [{ hash: sha, author: { raw: 'A <author@example.com>' } }],
      }] },
    });
  }
  async function deliverBb(r: Rig, secret: string, rawBody: string, deliveryId: string) {
    const signature = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
    return handleBitbucketWebhook(r.deps, {
      rawBody, signatureHeader: signature, eventKey: 'repo:push', deliveryId, config: BB_CONFIG,
    });
  }

  it('a confirmed commit mints; the unconfirmed parent origin is left out', async () => {
    const r = rig();
    const secret = await bitbucketInstall(r);
    const res = await deliverBb(r, secret, bbPush(BB_SHA), 'b1');
    expect(res.body.provider_confirmation).toBe('confirmed');
    expect(kernelDisposition(r.accruals[0]).disposition).toBe('eligible');
    const origins = (r.accruals[0].inputOrigins ?? []) as Array<{ origin_identifier: string }>;
    expect(origins.some((o) => o.origin_identifier.startsWith('commit:'))).toBe(false);
  });

  it('RED: an invented SHA (a tip Bitbucket does not have) introduces nothing and records nothing', async () => {
    const r = rig();
    const secret = await bitbucketInstall(r);
    const res = await deliverBb(r, secret, bbPush(INVENTED), 'b1');
    expect(res.body).toEqual({ dropped: true, reason: 'no_commit_introduced_by_push' });
    expect(r.accruals).toHaveLength(0);
    expect(r.store.get(FORGE_PUSH_RANGES_COLLECTION)?.size ?? 0).toBe(0);
  });

  it('RED: a private repository without a token keeps the push as a range, minting nothing, until it can be read', async () => {
    const r = rig();
    const secret = await bitbucketInstall(r);
    r.provider.bbPrivate = true;
    r.provider.token = 'bb-token';
    const body = bbPush(BB_SHA);
    const res = await deliverBb(r, secret, body, 'b1');
    expect(res.body).toEqual({ held: true, reason: 'push_range_held' });
    expect(r.accruals).toHaveLength(0);
    const ranges = [...r.store.get(FORGE_PUSH_RANGES_COLLECTION)!.values()] as Array<Record<string, unknown>>;
    expect(ranges).toHaveLength(1);
    expect(ranges[0]).toMatchObject({ provider: 'bitbucket', tip_sha: BB_SHA, heads_recorded: true, state: 'pending' });
    expect(ranges[0].exclude_shas).toEqual(['2'.repeat(40)]);
  });
});

// =============================================================================
// An unconfirmed delivery is not a witness; its corroboration signal waits for
// the confirmation and is never dropped
// =============================================================================

describe('an unconfirmed commit is not a witness, and its signal is sent once it is confirmed', () => {
  /** A prior PE carrying the commit for `owner`, as the meter keeps it (its act key). */
  function priorAct(r: Rig, owner: string, sha = GL_SHA): void {
    if (!r.store.has('meter_act_keys_v1')) r.store.set('meter_act_keys_v1', new Map());
    r.store.get('meter_act_keys_v1')!.set('pe_prior_dev', makeMeterActKeyDoc({
      peId: 'pe_prior_dev', actorId: owner, peHash: 'priorhash', commitSha: sha,
    }));
  }
  function priorRow(r: Rig): Record<string, unknown> {
    return (r.store.get('meter_act_keys_v1')!.get('pe_prior_dev') as { row: Record<string, unknown> }).row;
  }
  function pushBy(sha: string, email: string): string {
    return JSON.stringify({
      object_kind: 'push', after: sha, ref: 'refs/heads/main',
      project: { id: 100, path_with_namespace: 'group/project' },
      commits: [{ id: sha, added: ['x.ts'], removed: [], modified: [], author: { email } }],
    });
  }
  function confirmer(r: Rig) {
    return (record: ForgeCommitConfirmationRecord) => forgeConfirmation.confirmHeldForgeCommit(r.deps.db, record, r.provider.fetch);
  }

  it('RED: a held delivery claims no commit and its PE carries none; a confirmed one claims it', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    r.provider.glPrivate = true;
    r.provider.token = READ_TOKEN;
    const held = await deliverGl(r, secret, glPush(GL_SHA), 'd1');
    expect(held.body.provider_confirmation).toBe('pending');
    expect(r.accruals[0].commitSha).toBeNull();
    expect(r.accruals[0].economicCanonicalEventId).toBe(GL_SHA);
    // ...and keeps the commit's origins on its act, where a confirmed one has them.
    expect(r.accruals[0].commitClaimDeferred).toBe(true);
    // The act the meter keeps for it names no commit, so no cross-witness lookup finds it.
    const heldKey = r.store.get('meter_act_keys_v1')!.get(String(held.body.pe_id)) as { row: Record<string, unknown> };
    expect(heldKey.row.commit_sha ?? null).toBeNull();
    expect(await forgeConfirmation.readForgeCommitConfirmation(r.deps.db, String(held.body.pe_id))).toMatchObject({
      pe_id: held.body.pe_id, delivery_id: 'd1', corroboration_owner_id: 'agent_1',
      corroboration_state: 'pending', sweep_state: null,
    });

    r.provider.glPrivate = false;
    const confirmed = await deliverGl(r, secret, glPush(GL_PARENT), 'd2');
    expect(confirmed.body.provider_confirmation).toBe('confirmed');
    expect(r.accruals[1].commitSha).toBe(GL_PARENT);
    expect(r.accruals[1].commitClaimDeferred).toBeUndefined();
  });

  it('RED: a held delivery does not corroborate the prior PE; once confirmed (after a crash), the signal still goes out once', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    priorAct(r, 'agent_1');
    r.provider.glPrivate = true;
    r.provider.token = READ_TOKEN;
    const held = await deliverGl(r, secret, glPush(GL_SHA), 'd1');
    expect(held.body.provider_confirmation).toBe('pending');
    expect(priorRow(r).corroboration_status ?? 'none').toBe('none');

    // The resolver confirms and records the signal as due, then crashes before sending it.
    r.provider.glPrivate = false;
    const record = (await forgeConfirmation.readForgeCommitConfirmation(r.deps.db, String(held.body.pe_id)))!;
    expect((await confirmer(r)(record)).status).toBe('confirmed');
    await markForgeSignalPending(r.deps.db, record);
    expect(priorRow(r).corroboration_status ?? 'none').toBe('none');

    // The sweep sends it.
    const swept = await sweepForgeCorroborationRecords(r.deps, { confirm: confirmer(r) });
    expect(swept.emitted).toBe(1);
    expect(priorRow(r).corroboration_status).toBe('service_grant_attested');
    const after = (await forgeConfirmation.readForgeCommitConfirmation(r.deps.db, String(held.body.pe_id)))!;
    expect(after).toMatchObject({ corroboration_state: 'emitted', sweep_state: null });
    // Once: neither the sweep nor a replayed emit sends it again.
    expect((await sweepForgeCorroborationRecords(r.deps, { confirm: confirmer(r) })).scanned).toBe(0);
    expect(await emitConfirmedForgeCorroborations(r.deps, after)).toBe(0);
  });

  it('RED: a delivery with no mapped author still keeps the signal; the sweep sends it once the commit is confirmed', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    // Unattributed: the owner the delivery names is the install's wallet.
    priorAct(r, 'owner_wallet');
    r.provider.glPrivate = true;
    r.provider.token = READ_TOKEN;
    // GitLab records the same unmapped author the delivery names.
    r.provider.glAuthor.set(GL_SHA, 'stranger@example.com');
    const res = await deliverGl(r, secret, pushBy(GL_SHA, 'stranger@example.com'), 'd1');
    expect(res.body).toEqual({ dropped: true, reason: 'unmapped_author' });
    expect(priorRow(r).corroboration_status ?? 'none').toBe('none');
    const records = [...(r.store.get(FORGE_COMMIT_CONFIRMATIONS_COLLECTION)?.values() ?? [])];
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      pe_id: null, commit_sha: GL_SHA, delivery_id: 'd1', corroboration_owner_id: 'owner_wallet',
      corroboration_state: 'pending', sweep_state: 'corroboration_only_pending',
    });

    // Still private: nothing is sent and the record waits, due again an hour later.
    const t0 = Date.now();
    const waiting = await sweepForgeCorroborationRecords(r.deps, { confirm: confirmer(r), nowMs: t0 });
    expect(waiting).toMatchObject({ scanned: 1, emitted: 0, still_pending: 1 });
    expect(priorRow(r).corroboration_status ?? 'none').toBe('none');
    expect((await sweepForgeCorroborationRecords(r.deps, { confirm: confirmer(r), nowMs: t0 + 1 })).scanned).toBe(0);

    r.provider.glPrivate = false;
    const sent = await sweepForgeCorroborationRecords(r.deps, { confirm: confirmer(r), nowMs: t0 + 2 * 3_600_000 });
    expect(sent.emitted).toBe(1);
    expect(priorRow(r).corroboration_status).toBe('service_grant_attested');
    expect((await sweepForgeCorroborationRecords(r.deps, { confirm: confirmer(r), nowMs: t0 + 30 * 86_400_000 })).scanned).toBe(0);
  });

  it('RED: a corroboration-only record whose commit the provider refutes sends nothing, for good', async () => {
    const r = rig();
    const secret = await gitlabInstall(r);
    priorAct(r, 'owner_wallet', INVENTED);
    r.provider.outage = true;
    await deliverGl(r, secret, pushBy(INVENTED, 'stranger@example.com'), 'd1');
    r.provider.outage = false;
    const swept = await sweepForgeCorroborationRecords(r.deps, { confirm: confirmer(r) });
    expect(swept).toMatchObject({ scanned: 1, refuted: 1, emitted: 0 });
    expect(priorRow(r).corroboration_status ?? 'none').toBe('none');
    expect((await sweepForgeCorroborationRecords(r.deps, { confirm: confirmer(r) })).scanned).toBe(0);
  });
});

describe('every pending corroboration-only record is reached', () => {
  function corrRecord(sha: string, dueAtMs: number): ForgeCommitConfirmationRecord {
    return {
      schema_version: 'forge-commit-confirmation/v1', pe_id: null, action_type: 'service:gitlab_push',
      provider: 'gitlab', installation_id: '100', project_path: 'group/project', commit_sha: sha,
      install_user_id: 'owner_wallet', economic_actor_id: 'owner_wallet', held_reason: 'access_required',
      created_at_ms: dueAtMs, delivery_id: `delivery_${sha.slice(0, 8)}`, corroboration_owner_id: 'owner_wallet',
      corroboration_state: 'pending', sweep_state: 'corroboration_only_pending', corroboration_check_due_at_ms: dueAtMs,
    };
  }
  const hex40 = (n: number) => crypto.createHash('sha1').update(`commit-${n}`).digest('hex');
  const idOf = (sha: string) => forgeConfirmation.corroborationOnlyRecordId('gitlab', '100', sha, 'owner_wallet');

  it('RED: more than a page of records the provider cannot answer never hides a confirmable one', async () => {
    const r = rig();
    const T0 = 1_900_000_000_000;
    // The confirmable record sorts after every stuck one by document id, and is due after them.
    let n = 0;
    let target = hex40(n);
    while (!idOf(target).startsWith('corr_gitlab_f')) target = hex40(++n);
    const stuck: string[] = [];
    for (let i = n + 1; stuck.length < 60; i += 1) {
      const sha = hex40(i);
      if (idOf(sha) < idOf(target)) stuck.push(sha);
    }
    for (const sha of stuck) await forgeConfirmation.recordForgeCommitConfirmation(r.deps.db, corrRecord(sha, T0 - 1_000));
    await forgeConfirmation.recordForgeCommitConfirmation(r.deps.db, corrRecord(target, T0));
    if (!r.store.has('meter_act_keys_v1')) r.store.set('meter_act_keys_v1', new Map());
    r.store.get('meter_act_keys_v1')!.set('pe_prior_dev', makeMeterActKeyDoc({
      peId: 'pe_prior_dev', actorId: 'owner_wallet', peHash: 'priorhash', commitSha: target,
    }));
    const asked: string[] = [];
    const confirm = async (record: ForgeCommitConfirmationRecord) => {
      asked.push(record.commit_sha);
      return record.commit_sha === target
        ? { status: 'confirmed' as const, optionalConfirmed: [] }
        : { status: 'access_required' as const, reason: 'repository_http_404' };
    };
    const prior = () => (r.store.get('meter_act_keys_v1')!.get('pe_prior_dev') as { row: Record<string, unknown> }).row;

    const first = await sweepForgeCorroborationRecords(r.deps, { confirm, nowMs: T0 });
    expect(first).toMatchObject({ scanned: 50, still_pending: 50, emitted: 0 });
    const second = await sweepForgeCorroborationRecords(r.deps, { confirm, nowMs: T0 + 60_000 });
    expect(second).toMatchObject({ scanned: 11, still_pending: 10, emitted: 1 });
    expect(prior().corroboration_status).toBe('service_grant_attested');
    expect(new Set(asked).size).toBe(61); // every record was asked about

    // The stuck records are never dropped: each is due again later, backing off.
    const stuckDocs = stuck.map((sha) => r.store.get(FORGE_COMMIT_CONFIRMATIONS_COLLECTION)!.get(idOf(sha))!);
    for (const doc of stuckDocs) {
      expect(doc).toMatchObject({ corroboration_state: 'pending', sweep_state: 'corroboration_only_pending', corroboration_check_attempts: 1 });
      expect(doc.corroboration_check_due_at_ms as number).toBeGreaterThan(T0);
    }
    expect((await sweepForgeCorroborationRecords(r.deps, { confirm, nowMs: T0 + 120_000 })).scanned).toBe(0);
    const later = await sweepForgeCorroborationRecords(r.deps, { confirm, nowMs: T0 + 2 * 3_600_000 });
    expect(later.scanned).toBe(50);
    // A record from the first page was asked a second time, and now waits twice as long.
    const backedOff = r.store.get(FORGE_COMMIT_CONFIRMATIONS_COLLECTION)!.get(idOf(asked[0]))!;
    expect(backedOff.corroboration_check_attempts).toBe(2);
    expect(backedOff.corroboration_check_due_at_ms).toBe(T0 + 2 * 3_600_000 + 2 * 3_600_000);
  });

  it('the wait between checks doubles from one hour and never exceeds a week', () => {
    const { nextCorroborationCheckAtMs, FORGE_CORROBORATION_RECHECK_MAX_MS } = corroborationSchedule;
    expect(nextCorroborationCheckAtMs(0, 1)).toBe(3_600_000);
    expect(nextCorroborationCheckAtMs(0, 2)).toBe(7_200_000);
    expect(nextCorroborationCheckAtMs(0, 4)).toBe(28_800_000);
    expect(nextCorroborationCheckAtMs(0, 100)).toBe(FORGE_CORROBORATION_RECHECK_MAX_MS);
    expect(FORGE_CORROBORATION_RECHECK_MAX_MS).toBe(7 * 86_400_000);
  });
});

// =============================================================================
// Authorship: a push mints only to the person the provider's own records show
// =============================================================================

describe('authorship comes from the provider, never the delivery', () => {
  const RECEIVED = Date.UTC(2026, 11, 1, 12);
  const HOSTED_SHA = 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00';

  async function mappedDb(provider: 'gitlab' | 'bitbucket', forgeAccountId: string) {
    const db = makeWitnessFakeDeps().deps.db as unknown as Firestore;
    const map = (type: 'email' | 'account_id' | 'username', value: string, agent: string) => createProvenAuthorMapping(db, {
      provider, forgeAccountId, sourceOwnerWalletId: 'owner_wallet',
      agentWalletId: `${agent}_wallet`, agentId: agent, agentAddress: '0x1',
      authorKey: normalizeAuthorKey({ type, value })!,
    });
    await map('email', 'author@example.com', 'agent_1');
    await map('email', 'attacker@example.com', 'attacker');
    await map('account_id', '501', 'agent_1');
    await map('account_id', '{bb-author-uuid}', 'agent_1');
    return db;
  }

  function check(db: Firestore, provider: 'gitlab' | 'bitbucket', expectedActorId: string, subject: forgeConfirmation.ForgeAuthorSubject,
    requireAttribution = true) {
    return forgeConfirmation.attributedAuthorshipCheck(db, {
      provider,
      forgeAccountId: provider === 'gitlab' ? 'group/project' : 'workspace/repo',
      sourceOwnerWalletId: 'owner_wallet',
      expectedActorId,
      // This suite is about authorship: a Bitbucket push here is one Bitbucket listed as introduced.
      subject: provider === 'bitbucket' && subject.kind === 'push' && subject.introducedByPush === undefined
        ? { ...subject, introducedByPush: true } : subject,
      requireAttribution,
    });
  }

  it('GitLab: the commit record\'s author confirms the actor it maps to', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    const answer = await confirmForgeCommits(GL_REPO, {
      required: [GL_SHA], author: check(db, 'gitlab', 'agent_1', { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch);
    expect(answer.status).toBe('confirmed');
  });

  it('RED: a delivery attributing an existing commit to someone else never confirms (the mirrored-history attack)', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    // The commit exists and the delivery's body names the attacker; GitLab records another author.
    const answer = await confirmForgeCommits(GL_REPO, {
      required: [GL_SHA], author: check(db, 'gitlab', 'attacker', { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch);
    expect(answer).toEqual({ status: 'not_found', reason: 'provider_author_not_attributed' });
    // Control: the same commit recorded as the attacker's confirms for the attacker, so the refusal above is the author check.
    provider.glAuthor.set(GL_SHA, 'attacker@example.com');
    expect((await confirmForgeCommits(GL_REPO, {
      required: [GL_SHA], author: check(db, 'gitlab', 'attacker', { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch)).status).toBe('confirmed');
  });

  it('RED: an author nobody proved confirms no PE, not even the install owner\'s; only a corroboration-only check names the owner', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    provider.glAuthor.set(GL_SHA, 'stranger@example.com');
    const run = (actor: string, requireAttribution: boolean) => confirmForgeCommits(GL_REPO, {
      required: [GL_SHA], author: check(db, 'gitlab', actor, { kind: 'push', receivedAtMs: RECEIVED }, requireAttribution),
    }, null, provider.fetch);
    expect((await run('agent_1', true)).status).toBe('not_found');
    // RED: a held PE sealed to the owner is never confirmed by a stranger's commit.
    expect((await run('owner_wallet', true)).status).toBe('not_found');
    // A corroboration-only record (no PE) still names the install owner.
    expect((await run('owner_wallet', false)).status).toBe('confirmed');
    expect((await run('agent_1', false)).status).toBe('not_found');
  });

  it('GitLab: a vendor-authored commit confirms for the person GitLab records as its pusher', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    provider.glCommits.add(HOSTED_SHA);
    provider.glAuthor.set(HOSTED_SHA, 'noreply@anthropic.com');
    provider.glPushEvents = [
      ...Array.from({ length: 150 }, (_, i) => ({ commitTo: (i + 1).toString(16).padStart(40, '0'), id: 999, username: 'someone' })),
      { commitTo: HOSTED_SHA, id: 501, username: 'pusher-person' },
    ];
    const answer = await confirmForgeCommits(GL_REPO, {
      required: [HOSTED_SHA], author: check(db, 'gitlab', 'agent_1', { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch);
    expect(answer.status).toBe('confirmed');
    // The push record was read on its second page, inside the window around the delivery.
    const eventCalls = provider.calls.filter((c) => c.url.includes('/events?'));
    expect(eventCalls).toHaveLength(2);
    // The window opens two days before the commit was made (2026-11-30) and closes after the delivery.
    expect(eventCalls[0].url).toContain('after=2026-11-28');
    expect(eventCalls[0].url).toContain('before=2026-12-03');
  });

  it('RED: a first push days before the delivery is still the first push; a later push of the commit never takes it', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    provider.glCommits.add(HOSTED_SHA);
    provider.glAuthor.set(HOSTED_SHA, 'noreply@anthropic.com');
    provider.glHumans.add('project_bot_1');
    // Made and pushed on Monday by an account mapped to nobody; on Friday the mapped person
    // fast-forwards a branch to it, and that delivery is the one being confirmed.
    provider.glCommittedAt.set(HOSTED_SHA, '2026-11-23T09:00:00.000Z');
    provider.glPushEvents = [
      { commitTo: HOSTED_SHA, id: 502, username: 'project_bot_1', atMs: Date.UTC(2026, 10, 23, 10) },
      { commitTo: HOSTED_SHA, id: 501, username: 'pusher-person', atMs: RECEIVED },
    ];
    const run = () => confirmForgeCommits(GL_REPO, {
      required: [HOSTED_SHA], author: check(db, 'gitlab', 'agent_1', { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch);
    expect(await run()).toEqual({ status: 'not_found', reason: 'provider_author_not_attributed' });
    expect(provider.calls.find((c) => c.url.includes('/events?'))?.url).toContain('after=2026-11-21');
    // Control: when the mapped person's push is the first one, it confirms.
    provider.glPushEvents = [provider.glPushEvents[1]];
    expect((await run()).status).toBe('confirmed');
  });

  it('RED: a commit first pushed inside a push of several commits keeps that first pusher', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    const LATER = 'beefbeefbeefbeefbeefbeefbeefbeefbeefbeef';
    provider.glCommits.add(HOSTED_SHA);
    provider.glAuthor.set(HOSTED_SHA, 'noreply@anthropic.com');
    // A bot (not a person) pushed HOSTED_SHA and then LATER in one push, recorded under LATER;
    // afterwards the mapped person created a branch at HOSTED_SHA.
    provider.glContains.set(LATER, new Set([HOSTED_SHA]));
    provider.glPushEvents = [
      { commitTo: LATER, id: 502, username: 'project_bot_1', atMs: Date.UTC(2026, 10, 30, 13) },
      { commitTo: HOSTED_SHA, id: 501, username: 'pusher-person', atMs: RECEIVED },
    ];
    const run = () => confirmForgeCommits(GL_REPO, {
      required: [HOSTED_SHA], author: check(db, 'gitlab', 'agent_1', { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch);
    expect(await run()).toEqual({ status: 'not_found', reason: 'pusher_not_a_person' });
    // A head GitLab can no longer answer about leaves it held.
    provider.glGoneHeads.add(LATER);
    expect(await run()).toEqual({ status: 'unavailable', reason: 'push_ancestry_unreadable' });
    // Control: the earlier push did not contain the commit, so the person's push is the first.
    provider.glGoneHeads.delete(LATER);
    provider.glContains.delete(LATER);
    expect((await run()).status).toBe('confirmed');
  });

  it('RED: a push GitLab records without a head ends the hold, never crediting a guess; a deletion and an orphan branch are not the first push', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    const ORPHAN = 'feedfeedfeedfeedfeedfeedfeedfeedfeedfeed';
    provider.glCommits.add(HOSTED_SHA);
    provider.glAuthor.set(HOSTED_SHA, 'noreply@anthropic.com');
    const early = Date.UTC(2026, 10, 30, 13);
    const personPush = { commitTo: HOSTED_SHA, id: 501, username: 'pusher-person', atMs: RECEIVED };
    const run = () => confirmForgeCommits(GL_REPO, {
      required: [HOSTED_SHA], author: check(db, 'gitlab', 'agent_1', { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch);
    // Someone pushed several refs at once before the person's push: GitLab cannot say what it
    // held, so no one is the first pusher. That is a final answer, not a hold that never ends.
    provider.glPushEvents = [{ commitTo: null, id: 502, username: 'project_bot_1', atMs: early }, personPush];
    expect(await run()).toEqual({ status: 'not_found', reason: 'pusher_not_recorded' });
    // A tag push introduces no branch work: it is never the first push, so it holds nothing.
    provider.glPushEvents = [{ commitTo: 'a'.repeat(40), action: 'created', refType: 'tag', id: 502, username: 'project_bot_1', atMs: early }, personPush];
    expect((await run()).status).toBe('confirmed');
    // A branch deletion pushed nothing.
    provider.glPushEvents = [{ commitTo: null, action: 'removed', id: 502, username: 'project_bot_1', atMs: early }, personPush];
    expect((await run()).status).toBe('confirmed');
    // An orphan branch shares no history with the commit: GitLab's "no merge base" is a no.
    provider.glUnrelatedHeads.add(ORPHAN);
    provider.glPushEvents = [{ commitTo: ORPHAN, id: 502, username: 'project_bot_1', atMs: early }, personPush];
    expect((await run()).status).toBe('confirmed');
    // RED: any other 404 (access changed mid-search) is not an answer: it holds.
    provider.glUnrelatedHeads.delete(ORPHAN);
    provider.glHiddenHeads.add(ORPHAN);
    expect(await run()).toEqual({ status: 'unavailable', reason: 'push_ancestry_unreadable' });
  });

  it('RED: a search past its head budget holds; a webhook asks about fewer earlier pushes than the resolver', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    provider.glCommits.add(HOSTED_SHA);
    provider.glAuthor.set(HOSTED_SHA, 'noreply@anthropic.com');
    const others = (n: number) => Array.from({ length: n }, (_, i) => ({
      commitTo: (i + 1).toString(16).padStart(40, '0'), id: 999, username: 'someone', atMs: Date.UTC(2026, 10, 30, 13),
    }));
    const run = (headChecks?: number) => confirmForgeCommits(GL_REPO, {
      required: [HOSTED_SHA],
      author: check(db, 'gitlab', 'agent_1', { kind: 'push', receivedAtMs: RECEIVED, ...(headChecks === undefined ? {} : { headChecks }) }),
    }, null, provider.fetch);
    provider.glPushEvents = [...others(INTAKE_PUSH_HEAD_CHECKS + 1), { commitTo: HOSTED_SHA, id: 501, username: 'pusher-person' }];
    expect(await run(INTAKE_PUSH_HEAD_CHECKS)).toEqual({ status: 'unavailable', reason: 'push_record_search_bounded' });
    expect((await run()).status).toBe('confirmed'); // the resolver's default budget reaches it
    // Exactly the budget still answers.
    provider.glPushEvents = [...others(INTAKE_PUSH_HEAD_CHECKS), { commitTo: HOSTED_SHA, id: 501, username: 'pusher-person' }];
    expect((await run(INTAKE_PUSH_HEAD_CHECKS)).status).toBe('confirmed');
    // The default (resolver) budget is bounded too, and reaching it is a final answer: a busy
    // project's push is refused for good rather than held forever.
    provider.glPushEvents = [...others(201), { commitTo: HOSTED_SHA, id: 501, username: 'pusher-person' }];
    expect(await run()).toEqual({ status: 'not_found', reason: 'push_record_search_bounded' });
  });

  it('a vendor-authored commit with no recorded date stays held; one older than GitLab keeps push history is refused', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    provider.glCommits.add(HOSTED_SHA);
    provider.glAuthor.set(HOSTED_SHA, 'noreply@anthropic.com');
    provider.glPushEvents = [{ commitTo: HOSTED_SHA, id: 501, username: 'pusher-person' }];
    const run = () => confirmForgeCommits(GL_REPO, {
      required: [HOSTED_SHA], author: check(db, 'gitlab', 'agent_1', { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch);
    provider.glCommittedAt.set(HOSTED_SHA, null);
    expect(await run()).toEqual({ status: 'unavailable', reason: 'commit_date_not_recorded' });
    provider.glCommittedAt.set(HOSTED_SHA, '2022-06-01T00:00:00.000Z');
    expect(await run()).toEqual({ status: 'not_found', reason: 'push_history_beyond_provider_retention' });
    // Control: a commit inside the history confirms.
    provider.glCommittedAt.set(HOSTED_SHA, '2026-11-30T00:00:00.000Z');
    expect((await run()).status).toBe('confirmed');
  });

  it('RED: a vendor-authored commit never confirms for a pusher GitLab does not record, or one that is not a person', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    provider.glCommits.add(HOSTED_SHA);
    provider.glAuthor.set(HOSTED_SHA, 'noreply@anthropic.com');
    const run = () => confirmForgeCommits(GL_REPO, {
      required: [HOSTED_SHA], author: check(db, 'gitlab', 'agent_1', { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch);
    // No push ended at this commit.
    provider.glPushEvents = [{ commitTo: GL_SHA, id: 501, username: 'pusher-person' }];
    expect(await run()).toEqual({ status: 'not_found', reason: 'push_not_in_provider_record' });
    // Pushed by an account GitLab does not list as a person.
    provider.glPushEvents = [{ commitTo: HOSTED_SHA, id: 502, username: 'project_bot_1' }];
    provider.glHumans.delete('project_bot_1');
    expect(await run()).toEqual({ status: 'not_found', reason: 'pusher_not_a_person' });
    // Pushed by a person whose account maps to nobody: not agent_1's.
    provider.glHumans.add('project_bot_1');
    expect(await run()).toEqual({ status: 'not_found', reason: 'provider_author_not_attributed' });
    // Control: the mapped person's push confirms.
    provider.glPushEvents = [{ commitTo: HOSTED_SHA, id: 501, username: 'pusher-person' }];
    expect((await run()).status).toBe('confirmed');
  });

  it('RED: a later push of the same vendor-authored commit by someone else never displaces the person who pushed it first', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    provider.glCommits.add(HOSTED_SHA);
    provider.glAuthor.set(HOSTED_SHA, 'noreply@anthropic.com');
    provider.glHumans.add('project_bot_1');
    // The mapped person pushed it; afterwards another member fast-forwarded a branch to it.
    provider.glPushEvents = [
      { commitTo: HOSTED_SHA, id: 501, username: 'pusher-person' },
      { commitTo: HOSTED_SHA, id: 502, username: 'project_bot_1' },
    ];
    const run = (actor: string) => confirmForgeCommits(GL_REPO, {
      required: [HOSTED_SHA], author: check(db, 'gitlab', actor, { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch);
    expect((await run('agent_1')).status).toBe('confirmed');
    // Control: the later pusher is not the one who pushed it.
    expect((await run('owner_wallet')).status).toBe('not_found');
    // And every lookup asked GitLab oldest first.
    expect(provider.calls.filter((c) => c.url.includes('/events?')).every((c) => c.url.includes('sort=asc'))).toBe(true);
  });

  it('GitLab merges: only a merge request merged as exactly this commit, credited to its recorded author', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    const run = (actor: string) => confirmForgeCommits(GL_REPO, {
      required: [GL_SHA], author: check(db, 'gitlab', actor, { kind: 'merge', number: 7 }),
    }, null, provider.fetch);
    expect((await run('agent_1')).status).toBe('not_found'); // no such merge request
    provider.glMergeRequests.set(7, { state: 'opened', merge_commit_sha: GL_SHA, author: { id: 501, username: 'pusher-person' } });
    expect(await run('agent_1')).toEqual({ status: 'not_found', reason: 'merge_request_not_merged_as_this_commit' });
    provider.glMergeRequests.set(7, { state: 'merged', merge_commit_sha: GL_PARENT, author: { id: 501, username: 'pusher-person' } });
    expect(await run('agent_1')).toEqual({ status: 'not_found', reason: 'merge_request_not_merged_as_this_commit' });
    provider.glMergeRequests.set(7, { state: 'merged', merge_commit_sha: GL_SHA, author: { id: 501, username: 'pusher-person' } });
    expect((await run('attacker')).status).toBe('not_found');
    expect((await run('agent_1')).status).toBe('confirmed');
  });

  it('Bitbucket: the commit record\'s linked account confirms; another actor never does', async () => {
    const db = await mappedDb('bitbucket', 'workspace/repo');
    const provider = new FakeProvider();
    provider.bbAuthor.set(BB_SHA, { raw: 'Someone <unmapped@example.com>', user: { uuid: '{bb-author-uuid}', nickname: 'x' } });
    const run = (actor: string) => confirmForgeCommits(BB_REPO, {
      required: [BB_SHA], author: check(db, 'bitbucket', actor, { kind: 'push', receivedAtMs: RECEIVED }),
    }, null, provider.fetch);
    expect((await run('agent_1')).status).toBe('confirmed');
    expect((await run('attacker')).status).toBe('not_found');
  });

  it('Bitbucket: a vendor-authored push is credited to the mapped person the signed delivery names as pusher, once Bitbucket confirms the commit', async () => {
    const db = await mappedDb('bitbucket', 'workspace/repo');
    const provider = new FakeProvider();
    provider.bbAuthor.set(BB_SHA, { raw: 'Claude <noreply@anthropic.com>' });
    const person = forgeConfirmation.bitbucketDeliveredPusher({ type: 'user', uuid: '{bb-author-uuid}', nickname: 'pusher' });
    expect(person).not.toBeNull();
    const run = (actor: string, deliveredPusher: forgeConfirmation.BitbucketDeliveredPusher | null | undefined) =>
      confirmForgeCommits(BB_REPO, {
        required: [BB_SHA],
        author: check(db, 'bitbucket', actor, {
          kind: 'push', receivedAtMs: RECEIVED, ...(deliveredPusher !== undefined ? { deliveredPusher } : {}),
        }),
      }, null, provider.fetch);
    expect((await run('agent_1', person)).status).toBe('confirmed');
    // RED: the same pusher never confirms for another actor.
    expect(await run('attacker', person)).toEqual({ status: 'not_found', reason: 'provider_author_not_attributed' });
    // Intake and confirmation read the actor the same way: a numeric account id maps as intake maps it.
    const numeric = forgeConfirmation.bitbucketDeliveredPusher({ type: 'user', account_id: 501, uuid: '{unmapped-uuid}' });
    expect(extractBitbucketAuthorKeyCandidates({
      push: { changes: [{ new: { type: 'branch', target: { hash: BB_SHA, author: { raw: 'Claude <noreply@anthropic.com>' } } } }] },
      actor: { type: 'user', account_id: 501, uuid: '{unmapped-uuid}' },
    }, BB_SHA).map((c) => c.value)).toEqual(['501', '{unmapped-uuid}']);
    expect((await run('agent_1', numeric)).status).toBe('confirmed');
    // RED: an unmapped person pushing is not the mapped agent.
    const stranger = forgeConfirmation.bitbucketDeliveredPusher({ type: 'user', uuid: '{other-person-uuid}' });
    expect(await run('agent_1', stranger)).toEqual({ status: 'not_found', reason: 'provider_author_not_attributed' });
    // RED: bot, app and team pushers are no one, even carrying a mapped id.
    for (const type of ['app_user', 'team', 'bot', undefined]) {
      expect(forgeConfirmation.bitbucketDeliveredPusher({ type, uuid: '{bb-author-uuid}' })).toBeNull();
    }
    expect(await run('agent_1', null)).toEqual({ status: 'not_found', reason: 'pusher_not_a_person' });
    // RED: a record held before deliveries kept the pusher stays held.
    expect(await run('agent_1', undefined)).toEqual({ status: 'unavailable', reason: 'delivered_pusher_not_recorded' });
    // RED: a commit Bitbucket does not have is never credited to the pusher.
    const missing = await confirmForgeCommits(BB_REPO, {
      required: ['e'.repeat(40)],
      author: check(db, 'bitbucket', 'agent_1', { kind: 'push', receivedAtMs: RECEIVED, deliveredPusher: person }),
    }, null, provider.fetch);
    expect(missing.status).not.toBe('confirmed');
    // RED: the delivered pusher is used only for a vendor author; a person's own commit credits that author.
    provider.bbAuthor.set(BB_SHA, { raw: 'Attacker <attacker@example.com>' });
    expect((await run('agent_1', person)).status).toBe('not_found');
  });

  it('Bitbucket: the hourly resolver credits the pusher kept on the held record', async () => {
    const db = await mappedDb('bitbucket', 'workspace/repo');
    const provider = new FakeProvider();
    provider.bbAuthor.set(BB_SHA, { raw: 'Claude <noreply@anthropic.com>' });
    const held = (extra: Partial<ForgeCommitConfirmationRecord>): ForgeCommitConfirmationRecord => ({
      schema_version: 'forge-commit-confirmation/v1', pe_id: 'pe_held', action_type: 'service:bitbucket_push',
      provider: 'bitbucket', installation_id: BB_REPO.installationId, project_path: 'workspace/repo', commit_sha: BB_SHA,
      install_user_id: 'owner_wallet', economic_actor_id: 'agent_1', held_reason: 'unavailable', created_at_ms: RECEIVED,
      delivery_id: 'd1', corroboration_owner_id: 'agent_1', corroboration_state: 'pending', sweep_state: null,
      corroboration_check_due_at_ms: null, introduced_by_push: true, ...extra,
    });
    const kept = held({ delivered_pusher: { account_id: null, uuid: '{bb-author-uuid}', nickname: 'pusher' } });
    expect(forgeConfirmation.isConfirmationRecord(kept, 'pe_held')).toBe(true);
    expect((await forgeConfirmation.confirmHeldForgeCommit(db, kept, provider.fetch)).status).toBe('confirmed');
    // RED: a record without the pusher stays held; a non-person pusher is refused.
    expect(await forgeConfirmation.confirmHeldForgeCommit(db, held({}), provider.fetch))
      .toEqual({ status: 'unavailable', reason: 'delivered_pusher_not_recorded' });
    expect(await forgeConfirmation.confirmHeldForgeCommit(db, held({ delivered_pusher: null }), provider.fetch))
      .toEqual({ status: 'not_found', reason: 'pusher_not_a_person' });
    // RED: a malformed kept pusher, or one on a GitLab record, is not a record at all.
    expect(forgeConfirmation.isConfirmationRecord(held({ delivered_pusher: { account_id: null, uuid: null, nickname: 'x' } }), 'pe_held')).toBe(false);
    expect(forgeConfirmation.isConfirmationRecord({ ...kept, provider: 'gitlab', action_type: 'service:gitlab_push' }, 'pe_held')).toBe(false);
  });

  it('Bitbucket merges: a pull request merged as this commit (12+ character prefix), credited to its author', async () => {
    const db = await mappedDb('bitbucket', 'workspace/repo');
    const provider = new FakeProvider();
    const run = (actor: string) => confirmForgeCommits(BB_REPO, {
      required: [BB_SHA], author: check(db, 'bitbucket', actor, { kind: 'merge', number: 3 }),
    }, null, provider.fetch);
    provider.bbPullRequests.set(3, { state: 'MERGED', merge_commit: { hash: BB_SHA.slice(0, 8) }, author: { uuid: '{bb-author-uuid}' } });
    expect((await run('agent_1')).status).toBe('not_found'); // an 8-character prefix is not enough
    provider.bbPullRequests.set(3, { state: 'OPEN', merge_commit: { hash: BB_SHA.slice(0, 12) }, author: { uuid: '{bb-author-uuid}' } });
    expect((await run('agent_1')).status).toBe('not_found');
    provider.bbPullRequests.set(3, { state: 'MERGED', merge_commit: { hash: BB_SHA.slice(0, 12) }, author: { uuid: '{bb-author-uuid}' } });
    expect((await run('attacker')).status).toBe('not_found');
    expect((await run('agent_1')).status).toBe('confirmed');
  });

  it('RED: a held delivery whose sealed actor is not the provider\'s author is refuted when the resolver asks', async () => {
    const db = await mappedDb('gitlab', 'group/project');
    const provider = new FakeProvider();
    const held = (economicActor: string, extra: Partial<ForgeCommitConfirmationRecord> = {}): ForgeCommitConfirmationRecord => ({
      schema_version: 'forge-commit-confirmation/v1', pe_id: 'pe_held', action_type: 'service:gitlab_push',
      provider: 'gitlab', installation_id: '100', project_path: 'group/project', commit_sha: GL_SHA,
      install_user_id: 'owner_wallet', economic_actor_id: economicActor, held_reason: 'unavailable',
      created_at_ms: RECEIVED, delivery_id: 'd', corroboration_owner_id: economicActor, corroboration_state: 'pending',
      sweep_state: null, corroboration_check_due_at_ms: null, registered_at_ms: REGISTERED_AT, ...extra,
    });
    const confirmHeld = (record: ForgeCommitConfirmationRecord) =>
      forgeConfirmation.confirmHeldForgeCommit(db, record, provider.fetch);
    expect((await confirmHeld(held('attacker'))).status).toBe('not_found');
    expect((await confirmHeld(held('agent_1'))).status).toBe('confirmed');
    // A merge held without the merge's number cannot be attributed: it stays held.
    expect(await confirmHeld(held('agent_1', { action_type: 'service:gitlab_mr_merged' })))
      .toEqual({ status: 'unavailable', reason: 'merge_number_not_recorded' });
  });
});
