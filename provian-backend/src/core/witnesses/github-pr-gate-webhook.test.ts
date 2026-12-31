import crypto from 'crypto';
import type { AgentBankDeps } from '../agent-bank/types';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { handleGitHubWebhook } from './github-webhook';
import { approvePrMerge, mergeApprovedPr, syncPrGate } from './github-pr-gate';
import { GitHubPrApiError, PR_GATE_REPOSITORIES } from './github-pr-api';
import { PR_GATE_CONFIGS_COLLECTION, savePrGateConfig } from './github-pr-gate-config';

jest.mock('./github-pr-gate', () => ({ syncPrGate: jest.fn(async () => undefined), approvePrMerge: jest.fn(async () => true), mergeApprovedPr: jest.fn(async () => true) }));
const secret = 'a'.repeat(64);
const payload = () => ({ action: 'opened', repository: { name: 'provian', id: Number(PR_GATE_REPOSITORIES.provian.id),
  full_name: PR_GATE_REPOSITORIES.provian.name }, pull_request: { number: 1, head: { sha: 'a'.repeat(40) }, base: { ref: 'master', sha: 'f'.repeat(40) } }, installation: { id: 123 } });
const config = { enabled: true, webhookSecret: secret, appSlug: 'provian-git-witness' };
function input(value: unknown, signature?: string) {
  const rawBody = JSON.stringify(value);
  return { rawBody, signatureHeader: signature ?? `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`,
    eventType: 'pull_request', deliveryId: 'test-delivery', config };
}
describe('PR gate webhook isolation', () => {
  const prior = process.env.GITHUB_PR_GATE_ENABLED;
  beforeEach(() => { process.env.GITHUB_PR_GATE_ENABLED = 'true'; jest.clearAllMocks(); });
  afterAll(() => { if (prior === undefined) delete process.env.GITHUB_PR_GATE_ENABLED; else process.env.GITHUB_PR_GATE_ENABLED = prior; });
  const deps = () => ({ db: createFakeFirestore() }) as unknown as AgentBankDeps;
  it.each(['opened', 'reopened', 'synchronize'])('handles a signed %s event for the exact repository', async (action) => {
    await handleGitHubWebhook(deps(), input({ ...payload(), action }));
    expect(syncPrGate).toHaveBeenCalledWith(expect.anything(), 'provian', 1);
  });
  it('RED: invalid HMAC never reaches the PR gate', async () => {
    expect((await handleGitHubWebhook(deps(), input(payload(), 'sha256=' + '0'.repeat(64)))).status).toBe(401);
    expect(syncPrGate).not.toHaveBeenCalled();
  });
  it('RED: matching name with a foreign repository id never reaches the gate', async () => {
    const p = payload(); p.repository.id = 42;
    await handleGitHubWebhook(deps(), input(p)); expect(syncPrGate).not.toHaveBeenCalled();
  });
  it('only the owner’s signed submitted review can request a merge', async () => {
    const p = { ...payload(), action: 'submitted', sender: { id: 229043875 }, review: { id: 77, state: 'approved' } };
    const result = await handleGitHubWebhook(deps(), { ...input(p), eventType: 'pull_request_review' });
    expect(result.body.merged).toBe(true);
    expect(approvePrMerge).toHaveBeenCalledWith(expect.anything(), 'provian', 1, 77, { head_sha: 'a'.repeat(40), base_ref: 'master', base_sha: 'f'.repeat(40) });
    expect(mergeApprovedPr).toHaveBeenCalledTimes(1);
  });
  it('RED: an approved merge refused transiently retains its receipt for push retry', async () => {
    jest.mocked(mergeApprovedPr).mockResolvedValueOnce(false);
    const p = { ...payload(), action: 'submitted', sender: { id: 229043875 }, review: { id: 77, state: 'approved' } };
    const result = await handleGitHubWebhook(deps(), { ...input(p), eventType: 'pull_request_review' });
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('pr_gate_merge_pending');
    expect((await handleGitHubWebhook(deps(), { ...input(p), eventType: 'pull_request_review' })).body.merged).toBe(true);
  });
  it('RED: another reviewer or a merge comment never authorizes merge', async () => {
    await handleGitHubWebhook(deps(), { ...input({ ...payload(), action: 'submitted', sender: { id: 10 }, review: { id: 77 } }), eventType: 'pull_request_review' });
    await handleGitHubWebhook(deps(), { ...input({ ...payload(), action: 'created', sender: { id: 229043875 }, comment: { body: '/provian merge ' + 'a'.repeat(40) } }), eventType: 'issue_comment' });
    expect(approvePrMerge).not.toHaveBeenCalled(); expect(mergeApprovedPr).not.toHaveBeenCalled();
  });
  it('RED: clearing or synchronizing a PR never calls the merger', async () => {
    await handleGitHubWebhook(deps(), input(payload()));
    expect(mergeApprovedPr).not.toHaveBeenCalled();
  });
  it('merged-commit earning remains on the existing closed-event path', async () => {
    await handleGitHubWebhook(deps(), input({ ...payload(), action: 'closed' }));
    expect(syncPrGate).not.toHaveBeenCalled();
  });
});

describe('deliveries for a repository Provian does not own', () => {
  const prior = process.env.GITHUB_PR_GATE_ENABLED;
  beforeEach(() => { process.env.GITHUB_PR_GATE_ENABLED = 'true'; jest.clearAllMocks(); });
  afterAll(() => { if (prior === undefined) delete process.env.GITHUB_PR_GATE_ENABLED; else process.env.GITHUB_PR_GATE_ENABLED = prior; });
  const outside = (over: Record<string, unknown> = {}) => ({ action: 'opened', installation: { id: 123 }, sender: { id: 5, login: 'dev' },
    repository: { id: 5550001, name: 'thing', full_name: 'octo/thing', private: false, owner: { id: 9, login: 'octo' } }, pull_request: { number: 3 }, ...over });
  const by = { id: '41', login: 'm' };
  const gated = async () => {
    const fake = createFakeFirestore(); const deps = { db: fake } as unknown as AgentBankDeps;
    await savePrGateConfig(deps.db, { repoId: 5550001, fullName: 'octo/thing', ownerId: 9, installationId: 123, private: false },
      { enabled: true, burnAtomic: 25n * 10n ** 18n, exemptBots: [], reviewers: [by] }, by, 1000);
    return { fake, deps };
  };
  it('reaches the gate by id, and ends there when no wallet is linked', async () => {
    const { deps } = await gated();
    expect(await handleGitHubWebhook(deps, input(outside()))).toEqual({ status: 200, body: { ok: true, pr_gate_only: true } });
    expect(syncPrGate).toHaveBeenCalledWith(expect.anything(), '5550001', 3);
  });
  it('RED: the App on a repository nobody opted in never reaches the gate', async () => {
    expect((await handleGitHubWebhook({ db: createFakeFirestore() } as unknown as AgentBankDeps, input(outside()))).body.error).toBe('install_not_found');
    expect(syncPrGate).not.toHaveBeenCalled();
  });
  it('RED: an unsigned uninstall changes nothing; a signed one ends the gate', async () => {
    const { deps, fake } = await gated(); const row = () => fake.store.get(`${PR_GATE_CONFIGS_COLLECTION}/5550001`);
    const gone = { action: 'deleted', installation: { id: 123 } };
    await handleGitHubWebhook(deps, { ...input(gone, 'sha256=' + '0'.repeat(64)), eventType: 'installation' });
    expect(row()?.enabled).toBe(true);
    await handleGitHubWebhook(deps, { ...input(gone), eventType: 'installation' });
    expect(row()).toMatchObject({ enabled: false, installation_id: null });
    await handleGitHubWebhook(deps, input(outside())); expect(syncPrGate).not.toHaveBeenCalled();
  });
  it('an approving review there never merges', async () => {
    const { deps } = await gated();
    await handleGitHubWebhook(deps, { ...input(outside({ action: 'submitted', review: { id: 7, state: 'approved' } })), eventType: 'pull_request_review' });
    expect(approvePrMerge).not.toHaveBeenCalled(); expect(mergeApprovedPr).not.toHaveBeenCalled();
  });
  it('retries a passing failure, but not GitHub refusing the App there; ours is always retried', async () => {
    const { deps } = await gated();
    jest.mocked(syncPrGate).mockRejectedValueOnce(new Error('network'));
    expect((await handleGitHubWebhook(deps, input(outside()))).status).toBe(503);
    jest.mocked(syncPrGate).mockRejectedValueOnce(new GitHubPrApiError(403));
    expect((await handleGitHubWebhook(deps, input(outside()))).status).toBe(200);
    jest.mocked(syncPrGate).mockRejectedValueOnce(new GitHubPrApiError(403));
    expect((await handleGitHubWebhook(deps, input(payload()))).status).toBe(503);
  });
  it.each([403, 429])('RED: a rate limit (%s) is waited out, so draining the allowance does not leave an unpaid PR open', async (status) => {
    const { deps } = await gated(); const at = (receivedAt: number) => ({ ...input(outside()), durable: { receivedAt } }) as never;
    for (const [age, answer] of [[0, 503], [5 * 3_600_000, 503], [25 * 3_600_000, 200]] as const) {
      jest.mocked(syncPrGate).mockRejectedValueOnce(new GitHubPrApiError(status, 60_000));
      expect((await handleGitHubWebhook(deps, at(Date.now() - age))).status).toBe(answer);
    }
  });
});
