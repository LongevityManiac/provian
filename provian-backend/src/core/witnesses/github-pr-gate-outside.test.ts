import crypto from 'crypto';
import { ethers } from 'ethers';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { BURN_FLOOR_MAX_ATOMIC } from '../commons/burn-consumption';
import { STANDING_ALWAYS_PRESENT_FIELDS } from '../presentation/vocabulary-fields';
import { claimsDigest, encodePresentationToken, presentationBindingString, type PresentationPayload } from '../presentation/types';
import { reputationDirective } from '../presentation/verify';
import { loadPresentationSigningKey, signReputationPresentation } from '../presentation/signer';
import { CHALLENGE_MINIMUM_BURN_MAX_ATOMIC, parseChallengeEnvelope, verifyChallengeEnvelope } from '../presentation/challenge';
import { loadCommerceAttestationKeys } from '../presentation/jws-key-material';
import { acceptPrGatePresentation, approvePrMerge, PR_GATE_CHALLENGES_COLLECTION, PR_GATE_LATE_MS, issuePrGateChallenge, mergeApprovedPr, prGateExemption, prGateId, PR_GATES_COLLECTION,
  PR_GATE_SWEEP, readGitHubPr, sweepPrGates, syncPrGate, type PrGateDeps } from './github-pr-gate';
import { applyPrGateInstallationEvent, findPrGateByName, parsePrGateBurn, recordPrGateFacts, prGateForDelivery, PR_GATE_CONFIGS_COLLECTION,
  PR_GATE_MAX_BURN_ATOMIC, savePrGateConfig, type PrGateConfig } from './github-pr-gate-config';
import { GitHubPrApiError, isPrGateRepository, prGateKey, PR_GATE_REPOSITORIES, type PrGateApi, type PrGateRepository } from './github-pr-api';

const NOW = 1798700000000;
const REPO = 5550001; const OTHER = 5550002; const INSTALL = 77; const OWNER = 900;
const KEY: PrGateRepository = `${REPO}`; const OTHER_KEY: PrGateRepository = `${OTHER}`;
const AUTHOR = 123; const MAINTAINER = { id: '41', login: 'maintainer' };
const PVT = 10n ** 18n;
const WALLET = 'wallet_human_test'; const BURN = 'b'.repeat(64);
const wallet = new ethers.Wallet('0x' + '23'.repeat(32)); const ADDRESS = wallet.address.toLowerCase();
const pair = crypto.generateKeyPairSync('ed25519');
const env = { ATTESTATION_SIGNING_KEY: JSON.stringify({ ...pair.privateKey.export({ format: 'jwk' }), kid: 'pr-test' }) };
type Row = Record<string, unknown>;

/** GitHub as the gate sees it, one state per repository id. */
function github() {
  const repos = new Map<string, { prs: Map<number, Row>; comments: Row[]; runs: Row[]; writes: Array<{ method: string; suffix: string; body: unknown }>; access: Record<string, Row>; broken?: Error; private: boolean }>();
  const repo = (key: string) => {
    if (!repos.has(key)) repos.set(key, { prs: new Map(), comments: [], runs: [], writes: [], access: {}, private: false });
    return repos.get(key)!;
  };
  const api: PrGateApi = { call: jest.fn(async (key: PrGateRepository, method: string, suffix: string, body?: unknown) => {
    const at = repo(key);
    if (at.broken) throw at.broken;
    const number = Number(suffix.split('/')[2]);
    if (method === 'GET' && suffix.startsWith('/collaborators/')) {
      const login = suffix.split('/')[2];
      return at.access[login] ?? { permission: 'read', role_name: 'read', user: { id: AUTHOR, login } };
    }
    if (method === 'GET' && suffix.startsWith('/pulls?')) return [...at.prs.values()].filter((p) => p.state === 'open');
    const about = { full_name: `octo/repo${key}`, private: at.private };
    if (method === 'GET' && suffix === '') return { id: Number(key), ...about };
    if (method === 'GET' && /^\/pulls\/\d+$/.test(suffix)) {
      const pr = at.prs.get(number); const base = pr?.base as { repo: Row } | undefined;
      return { ...pr, base: { ...base, repo: { ...base?.repo, ...about } } };
    }
    if (method === 'GET' && suffix.includes('/events?')) return at.prs.get(number)?.closed_by ? [{ id: 9, event: 'closed', actor: at.prs.get(number)!.closed_by }] : [];
    if (method === 'GET' && suffix.includes('/comments?')) return at.comments;
    if (method === 'GET' && suffix.includes('/check-runs?')) return { check_runs: at.runs };
    at.writes.push({ method, suffix, body });
    if (method === 'POST' && suffix.endsWith('/comments')) { at.comments.push({ id: 9, ...(body as Row), user: { type: 'Bot' }, performed_via_github_app: { id: 4570525 } }); return at.comments[0]; }
    if (method === 'PATCH' && suffix.startsWith('/issues/comments/')) { Object.assign(at.comments[0], body); return at.comments[0]; }
    if (method === 'POST' && suffix === '/check-runs') { const run = { id: at.runs.length + 10, app: { id: 4570525 }, ...(body as Row) }; at.runs.push(run); return run; }
    if (method === 'PATCH' && suffix.startsWith('/check-runs/')) return Object.assign(at.runs.find((r) => r.id === number)!, body);
    if (method === 'PATCH' && /^\/pulls\/\d+$/.test(suffix)) {
      const pr = at.prs.get(number)!; pr.state = (body as Row).state;
      if (pr.state === 'closed') pr.closed_by = { type: 'Bot', login: 'provian-git-witness[bot]' };
      return pr;
    }
    return null;
  }) };
  const open = (key: string, number: number, extra: Row = {}) => {
    const pr: Row = { number, user: { id: AUTHOR, login: 'contributor', type: 'User' }, head: { sha: String(number).repeat(40).slice(0, 40), ref: 'x', repo: { id: 1 } },
      base: { ref: 'main', sha: 'f'.repeat(40), repo: { id: Number(key) } }, state: 'open', merged: false, draft: false,
      created_at: new Date(NOW + 1000).toISOString(), ...extra };
    repo(key).prs.set(number, pr); return pr;
  };
  return { api, repo, open };
}

async function setup(burn = 25n * PVT) {
  const fake = createFakeFirestore(); const db = fake as unknown as Firestore; const hub = github();
  fake.store.set(`wallets/${WALLET}`, { address: ADDRESS, user_id: 'human' });
  fake.store.set(`github_wallet_links_v1/${AUTHOR}_${WALLET}`, { github_id: String(AUTHOR), wallet_id: WALLET, verified_by: 'github_user_oauth', verified_at: NOW, revoked_at: null });
  const paid = (amount: bigint) => {
    fake.store.set(`pvt_burn_records/${BURN}`, { wallet_id: WALLET, status: 'recorded', verified: true, finality: 'final', amount_atomic: amount.toString() });
    fake.store.set(`burn_consumptions/${BURN}`, { wallet_id: WALLET, product: 'presentation' });
  };
  paid(burn);
  const turnOn = (id = REPO, atomic = burn, at = NOW, enabled = true, bots: string[] = []) => savePrGateConfig(db,
    { repoId: id, fullName: `octo/repo${id}`, ownerId: OWNER, installationId: INSTALL, private: false },
    { enabled, burnAtomic: atomic, exemptBots: bots, reviewers: [MAINTAINER] }, MAINTAINER, at);
  await turnOn();
  const deps: PrGateDeps = { db, api: hub.api, env, now: () => NOW + 60_000 };
  const config = (id = REPO) => fake.store.get(`${PR_GATE_CONFIGS_COLLECTION}/${id}`) as unknown as PrGateConfig;
  const gate = (number = 1, key: PrGateRepository = KEY) => fake.store.get(`${PR_GATES_COLLECTION}/${prGateId(key, number)}`);
  return { fake, db, hub, deps, turnOn, config, gate, paid };
}

async function tokenFor(deps: PrGateDeps, key: PrGateRepository, number: number, signedAt = deps.now!()): Promise<string> {
  const challenge = await issuePrGateChallenge(deps, key, number); const at = Math.floor(signedAt / 1000);
  const payload: PresentationPayload = { v: 2, tier: 'reputation', iss: 'https://provian.ai', sub: WALLET, presenter_address: ADDRESS,
    aud: challenge.audience, chal: challenge.challenge, iat: at, exp: at + 300, chal_exp: challenge.expiresAt,
    requester: { type: 'domain', id: 'provian.ai' }, jti: BURN, burn_id: BURN,
    reputation: { facts: Object.fromEntries(STANDING_ALWAYS_PRESENT_FIELDS.map((f) => [f, 0])), redacted: [], predicates: [] },
    presenter_pop: { scheme: 'eip191_secp256k1', signature: '' } };
  const binding = presentationBindingString({ tier: payload.tier, presenter_address: ADDRESS, aud: payload.aud, chal: payload.chal, iat: payload.iat,
    exp: payload.exp, jti: BURN, burn_id: BURN, claims_digest: claimsDigest({ tier: 'reputation', reputation_directive: reputationDirective(payload) }),
    requester: payload.requester, chal_exp: payload.chal_exp });
  const signed = { ...payload, presenter_pop: { scheme: 'eip191_secp256k1' as const, signature: await wallet.signMessage(binding) } };
  const key_ = loadPresentationSigningKey(env); if (!key_.ok) throw new Error('key');
  return encodePresentationToken({ tier: 'reputation', payload: signed, provian_jws: signReputationPresentation(signed, key_.key) });
}
const delivery = (over: Row = {}, repository: Row = {}) => ({ action: 'opened', installation: { id: INSTALL }, pull_request: { number: 1 },
  repository: { id: REPO, name: `repo${REPO}`, full_name: `octo/repo${REPO}`, private: false, owner: { id: OWNER }, ...repository }, ...over });

describe('the gate on a repository its maintainers turned it on for', () => {
  it('closes an unpaid PR with instructions, reopens it on the burn, asks the maintainers, and never merges', async () => {
    const { deps, hub, gate } = await setup(); const pr = hub.open(KEY, 1); const at = hub.repo(KEY);
    await syncPrGate(deps, KEY, 1);
    expect(pr.state).toBe('closed');
    const body = String(at.comments[0].body);
    expect(body).toContain('burns 25 PVT'); expect(body).toContain(`/v1/gates/github/${REPO}/1/challenge`);
    expect(body).toContain('Nobody receives it'); expect(body).not.toMatch(/LongevityManiac|50 PVT|\$[0-9]|insurance|fee/i);
    expect(at.writes.some((w) => w.suffix.includes('requested_reviewers'))).toBe(false);
    await acceptPrGatePresentation(deps, KEY, 1, await tokenFor(deps, KEY, 1));
    await syncPrGate(deps, KEY, 1);
    expect(pr.state).toBe('open'); expect(gate()?.cleared).toMatchObject({ burn_id: BURN, price_atomic: (25n * PVT).toString() });
    expect(at.writes.filter((w) => w.suffix === '/pulls/1/requested_reviewers')).toEqual([{ method: 'POST', suffix: '/pulls/1/requested_reviewers', body: { reviewers: ['maintainer'] } }]);
    expect(at.runs.at(-1)).toMatchObject({ conclusion: 'success' });
    expect(await approvePrMerge(deps, KEY, 1, 5, { head_sha: '1'.repeat(40), base_ref: 'main', base_sha: 'f'.repeat(40) })).toBe(false);
    Object.assign(gate()!, { merge_approval: { review_id: 5, head_sha: '1'.repeat(40), base_ref: 'main', base_sha: 'f'.repeat(40), approved_at: NOW * 2 } });
    expect(await mergeApprovedPr(deps, KEY, 1)).toBe(false);
    expect(at.writes.some((w) => w.method === 'PUT')).toBe(false);
  });
  it('names the price in the signed challenge, and our own repositories’ challenges carry nothing new', async () => {
    const { deps, hub } = await setup(); hub.open(KEY, 1);
    const envelope = await issuePrGateChallenge(deps, KEY, 1);
    expect(envelope.require).toEqual({ minimum_burn_atomic: (25n * PVT).toString() });
    const keys = loadCommerceAttestationKeys(env); if (!keys.ok) throw new Error('keys');
    const check = (e: unknown) => verifyChallengeEnvelope(parseChallengeEnvelope(e)!, { fetchRequesterKeys: async () => keys.keys, nowSeconds: NOW / 1000 + 60 });
    expect((await check(envelope)).status).toBe('verified');
    // RED: the price cannot be lowered or dropped on the way to the payer.
    expect((await check({ ...envelope, require: { minimum_burn_atomic: (15n * PVT).toString() } })).status).toBe('invalid');
    const { require: _dropped, ...without } = envelope;
    expect((await check(without)).status).toBe('invalid');
    hub.open(String(PR_GATE_REPOSITORIES.provian.id), 1); const own = hub.repo('provian');
    own.prs.set(1, hub.repo(String(PR_GATE_REPOSITORIES.provian.id)).prs.get(1)!);
    expect(Object.keys(await issuePrGateChallenge(deps, 'provian', 1))).toEqual(['v', 'audience', 'challenge', 'issuedAt', 'expiresAt', 'presenter', 'requester', 'sig']);
  });
  it('RED: a price change after the challenge does not strand the burn, and later PRs take the new price', async () => {
    const { deps, hub, turnOn, gate } = await setup(); hub.open(KEY, 1); hub.open(KEY, 2);
    const token = await tokenFor(deps, KEY, 1);
    await turnOn(REPO, 200n * PVT, NOW + 50_000);
    expect((await issuePrGateChallenge(deps, KEY, 1)).require?.minimum_burn_atomic).toBe((25n * PVT).toString());
    const later = { ...deps, now: () => NOW + 60_000 + 2_000_000 };
    expect((await issuePrGateChallenge(later, KEY, 1)).require?.minimum_burn_atomic).toBe((25n * PVT).toString());
    expect((await issuePrGateChallenge(deps, KEY, 2)).require?.minimum_burn_atomic).toBe((200n * PVT).toString());
    await acceptPrGatePresentation(deps, KEY, 1, token);
    expect(gate()?.cleared).toBeDefined();
  });
  it('RED: a burn below the price does not clear the PR', async () => {
    const { deps, hub, paid, gate } = await setup(); hub.open(KEY, 1);
    const token = await tokenFor(deps, KEY, 1); paid(25n * PVT - 1n);
    await expect(acceptPrGatePresentation(deps, KEY, 1, token)).rejects.toThrow('insufficient burn');
    expect(gate()?.cleared).toBeUndefined();
  });
  it('RED: a presentation for one repository clears nothing on another, even the same PR number and author', async () => {
    const { deps, hub, turnOn, gate } = await setup(); await turnOn(OTHER); hub.open(KEY, 1); hub.open(OTHER_KEY, 1);
    const token = await tokenFor(deps, KEY, 1);
    await issuePrGateChallenge(deps, OTHER_KEY, 1);
    await expect(acceptPrGatePresentation(deps, OTHER_KEY, 1, token)).rejects.toThrow('challenge_mismatch');
    await acceptPrGatePresentation(deps, KEY, 1, token);
    await expect(acceptPrGatePresentation(deps, OTHER_KEY, 1, token)).rejects.toThrow('challenge_mismatch');
    expect(gate(1, OTHER_KEY)?.cleared).toBeUndefined();
  });
  it('RED: a burn spent in time still counts after we were down past its challenge, and nothing signed late does', async () => {
    const { deps, hub, gate } = await setup(); hub.open(KEY, 1); hub.open(KEY, 2);
    const token = await tokenFor(deps, KEY, 1);
    const at = (ms: number): PrGateDeps => ({ ...deps, now: () => NOW + 60_000 + ms });
    // GitHub is down while the contributor presents, and comes back after both the token and the challenge have ended.
    hub.repo(KEY).broken = new GitHubPrApiError(502);
    await expect(acceptPrGatePresentation(at(1000), KEY, 1, token)).rejects.toThrow('502');
    hub.repo(KEY).broken = undefined;
    await expect(acceptPrGatePresentation(at(900_000 + PR_GATE_LATE_MS + 1000), KEY, 1, token)).rejects.toThrow('expired');
    await acceptPrGatePresentation(at(7_200_000), KEY, 1, token);
    expect(gate()?.cleared).toMatchObject({ burn_id: BURN });
    // Still one PR only.
    await expect(acceptPrGatePresentation(at(7_200_000), KEY, 2, token)).rejects.toThrow('challenge_mismatch');
    const late = await tokenFor(deps, KEY, 2, NOW + 60_000 + 1_800_000);
    await expect(acceptPrGatePresentation(at(1_900_000), KEY, 2, late)).rejects.toThrow('challenge_expired');
  });
  it('keeps an outside challenge on file for as long as it may be answered, and ours as long as before', async () => {
    const { deps, hub, fake } = await setup(); hub.open(KEY, 1); hub.repo('provian').prs.set(1, { ...hub.open('1', 1), base: { ref: 'master', sha: 'f'.repeat(40), repo: { id: PR_GATE_REPOSITORIES.provian.id } } });
    const kept = async (key: PrGateRepository) => {
      const { challenge } = await issuePrGateChallenge(deps, key, 1);
      const row = fake.store.get(`${PR_GATE_CHALLENGES_COLLECTION}/${crypto.createHash('sha256').update(challenge).digest('hex')}`);
      return (row?.expire_at as { toMillis(): number }).toMillis() - deps.now!();
    };
    expect(await kept(KEY)).toBe(900_000 + PR_GATE_LATE_MS); expect(await kept('provian')).toBe(900_000 + 3_600_000);
  });
  it('RED: a token Provian did not sign for this PR is refused without asking GitHub', async () => {
    const { deps, hub } = await setup(); hub.open(KEY, 1); const token = await tokenFor(deps, KEY, 1);
    const calls = (hub.api.call as jest.Mock).mock; const before = calls.calls.length;
    for (const bad of ['x', token.slice(0, -9), token.replace(/.{6}$/, 'AAAAAA')]) await expect(acceptPrGatePresentation(deps, KEY, 1, bad)).rejects.toMatchObject({ status: 403 });
    expect(calls.calls).toHaveLength(before);
  });
  it('RED: a halted agent is refused', async () => {
    const { deps, hub, fake, gate } = await setup(); hub.open(KEY, 1); const token = await tokenFor(deps, KEY, 1);
    fake.store.set(`agent_owner_halts_v1/${WALLET}`, { schema: 'agent-owner-halt/v1', wallet_id: WALLET, halted: true, generation: 1, signed_at_ms: NOW, event_at_ms: NOW, epoch: 0 });
    await expect(acceptPrGatePresentation(deps, KEY, 1, token)).rejects.toThrow('presenter_halted');
    expect(gate()?.cleared).toBeUndefined();
  });
  it('people with write access and listed bots need no burn; a login now held by someone else, and an unlisted bot, do', async () => {
    const { deps, hub, turnOn } = await setup(); const at = hub.repo(KEY);
    const pr = hub.open(KEY, 1);
    at.access.contributor = { permission: 'write', role_name: 'write', user: { id: AUTHOR, login: 'contributor' } };
    await syncPrGate(deps, KEY, 1);
    expect(pr.state).toBe('open'); expect(at.writes).toHaveLength(0);
    await expect(issuePrGateChallenge(deps, KEY, 1)).rejects.toMatchObject({ status: 409, message: 'author_exempt' });
    at.access.contributor = { permission: 'admin', role_name: 'admin', user: { id: 999, login: 'contributor' } };
    expect(await prGateExemption(deps, await readGitHubPr(deps, KEY, 1))).toBeNull();
    await turnOn(REPO, 25n * PVT, NOW + 1, true, ['dependabot[bot]']);
    const bot = hub.open(KEY, 2, { user: { id: 49699333, login: 'dependabot[bot]', type: 'Bot' } });
    await syncPrGate(deps, KEY, 2); expect(bot.state).toBe('open');
    const stranger = hub.open(KEY, 3, { user: { id: 5, login: 'other[bot]', type: 'Bot' } });
    await syncPrGate(deps, KEY, 3); expect(stranger.state).toBe('closed');
    await turnOn(REPO, 25n * PVT, NOW + 1, true, ['dependabot[bot]', 'copilot']);
    const agent = hub.open(KEY, 5, { user: { id: 198982749, login: 'Copilot', type: 'Bot' } });
    await syncPrGate(deps, KEY, 5); expect(agent.state).toBe('open');
    const namesake = hub.open(KEY, 6, { user: { id: AUTHOR, login: 'copilot', type: 'User' } });
    at.access.copilot = { permission: 'read', user: { id: AUTHOR, login: 'copilot' } };
    await syncPrGate(deps, KEY, 6); expect(namesake.state).toBe('closed');
    // A person cannot take a listed bot's exemption by name alone.
    const person = hub.open(KEY, 4, { user: { id: AUTHOR, login: 'dependabot[bot]', type: 'User' } });
    at.access['dependabot[bot]'] = { permission: 'read', user: { id: AUTHOR, login: 'x' } };
    await syncPrGate(deps, KEY, 4); expect(person.state).toBe('closed');
  });
});

describe('opting in, and leaving', () => {
  it('RED: a repository with the App but no maintainer’s choice is never touched', async () => {
    const { deps, db, hub } = await setup(); const pr = hub.open(OTHER_KEY, 1);
    expect(await prGateForDelivery(db, delivery({}, { id: OTHER, full_name: 'octo/unasked' }), NOW)).toBeNull();
    await applyPrGateInstallationEvent(db, 'installation', { action: 'created', installation: { id: INSTALL }, repositories: [{ id: OTHER }] }, NOW);
    await expect(syncPrGate(deps, OTHER_KEY, 1)).rejects.toThrow('gate_not_found');
    expect(pr.state).toBe('open'); expect(hub.repo(OTHER_KEY).writes).toHaveLength(0);
  });
  it('leaves alone PRs opened before the gate was turned on, and every unpaid PR once it is off', async () => {
    const { deps, hub, turnOn } = await setup();
    const old = hub.open(KEY, 1, { created_at: new Date(NOW - 1000).toISOString() });
    await syncPrGate(deps, KEY, 1); expect(old.state).toBe('open');
    await expect(issuePrGateChallenge(deps, KEY, 1)).rejects.toThrow('gate_not_on_for_pr');
    await turnOn(REPO, 25n * PVT, NOW + 50_000, false);
    const fresh = hub.open(KEY, 2); await syncPrGate(deps, KEY, 2); expect(fresh.state).toBe('open');
  });
  it('a burn on an issued challenge still reopens its PR after the maintainers turn the gate off', async () => {
    const { deps, hub, turnOn } = await setup(); const pr = hub.open(KEY, 1); await syncPrGate(deps, KEY, 1);
    const token = await tokenFor(deps, KEY, 1);
    await turnOn(REPO, 25n * PVT, NOW + 61_000, false);
    await acceptPrGatePresentation(deps, KEY, 1, token); await syncPrGate(deps, KEY, 1);
    expect(pr.state).toBe('open');
  });
  it.each([
    ['uninstalled', 'installation', { action: 'deleted' }], ['suspended', 'installation', { action: 'suspend' }],
    ['repository removed', 'installation_repositories', { action: 'removed', repositories_removed: [{ id: REPO }] }],
  ])('RED: %s ends the gate, leaves PRs as they are, and reinstalling does not bring it back', async (_name, event, payload) => {
    const { deps, db, hub, config, gate } = await setup(); const pr = hub.open(KEY, 1);
    await applyPrGateInstallationEvent(db, event, { ...payload, installation: { id: INSTALL } }, NOW + 1);
    expect(config()).toMatchObject({ enabled: false, installation_id: null, off_reason: 'app_removed' });
    expect(await prGateForDelivery(db, delivery(), NOW + 2)).toBeNull();
    await expect(syncPrGate(deps, KEY, 1)).rejects.toThrow('gate_not_found');
    await applyPrGateInstallationEvent(db, 'installation', { action: 'created', installation: { id: INSTALL }, repositories: [{ id: REPO }] }, NOW + 3);
    expect(config().enabled).toBe(false); expect(pr.state).toBe('open'); expect(gate()).toBeUndefined();
  });
  it('another installation’s removal, and a delivery older than the current choice, change nothing', async () => {
    const { db, config } = await setup();
    await applyPrGateInstallationEvent(db, 'installation', { action: 'deleted', installation: { id: 78 } }, NOW + 1);
    await applyPrGateInstallationEvent(db, 'installation_repositories', { action: 'removed', installation: { id: 78 }, repositories_removed: [{ id: REPO }] }, NOW + 1);
    await applyPrGateInstallationEvent(db, 'installation', { action: 'deleted', installation: { id: INSTALL } }, NOW - 1);
    expect(config().enabled).toBe(true);
  });
  it('RED: a transfer to a new owner ends the gate', async () => {
    const { db, config } = await setup();
    expect(await prGateForDelivery(db, delivery({}, { owner: { id: 901 }, full_name: 'buyer/repo' }), NOW + 1)).toBeNull();
    expect(config()).toMatchObject({ enabled: false, off_reason: 'transferred' });
  });
  it('a repository made private is left alone until it is public again', async () => {
    const { db, deps, hub } = await setup(); hub.open(KEY, 1); hub.repo(KEY).private = true;
    expect(await prGateForDelivery(db, delivery({}, { private: true }), NOW + 1)).toBeNull();
    await expect(issuePrGateChallenge(deps, KEY, 1)).rejects.toThrow('gate_not_found');
    expect(await prGateForDelivery(db, delivery(), NOW + 2)).toBe(KEY);
  });
  it('RED: GitHub’s own answer that it is private ends the look, is remembered, and an older delivery does not undo it', async () => {
    const { db, deps, hub, config } = await setup(); hub.open(KEY, 1); hub.repo(KEY).private = true;
    await expect(issuePrGateChallenge(deps, KEY, 1)).rejects.toThrow('gate_not_found');
    await expect(syncPrGate(deps, KEY, 1)).rejects.toThrow('gate_not_found');
    expect(hub.repo(KEY).writes).toHaveLength(0); expect(config().private).toBe(true);
    // Sent while it was still public, delivered after.
    expect(await prGateForDelivery(db, delivery({}, { full_name: 'octo/older' }), NOW + 59_000)).toBeNull();
    expect(config()).toMatchObject({ private: true, full_name: `octo/repo${REPO}` });
    expect(await prGateForDelivery(db, delivery(), NOW + 61_000)).toBe(KEY);
  });
  it('RED: a delivery that says nothing new still outdates the ones before it', async () => {
    const { db, config } = await setup();
    expect(await prGateForDelivery(db, delivery(), NOW + 10)).toBe(KEY);
    expect(await prGateForDelivery(db, delivery({}, { private: true }), NOW + 5)).toBe(KEY);
    expect(config().private).toBe(false);
    expect((await recordPrGateFacts(db, REPO, { fullName: 'octo/new', private: false }, NOW + 9))?.full_name).toBe(`octo/repo${REPO}`);
  });
  it('the daily sweep skips a private repository and resumes once it is public again', async () => {
    const { deps, hub, config } = await setup(); const pr = hub.open(KEY, 1); hub.repo(KEY).private = true;
    await sweepPrGates(deps, jest.fn(async () => undefined));
    expect(pr.state).toBe('open'); expect(config().private).toBe(true);
    hub.repo(KEY).private = false;
    await sweepPrGates({ ...deps, now: () => NOW + 180_000 }, jest.fn(async () => undefined));
    expect(config().private).toBe(false); expect(pr.state).toBe('closed');
  });
});

describe('a repository is its GitHub id, never its name', () => {
  it('RED: a repository named like ours, or like a repository id, is not ours', async () => {
    const { db } = await setup();
    const ours = PR_GATE_REPOSITORIES.provian;
    expect(await prGateForDelivery(db, delivery({}, { id: 42, name: 'provian', full_name: ours.name }), NOW)).toBeNull();
    expect(await prGateForDelivery(db, delivery({}, { id: 43, name: String(ours.id), full_name: `octo/${ours.id}` }), NOW)).toBeNull();
    expect(await prGateForDelivery(db, delivery({}, { id: ours.id, name: 'provian', full_name: ours.name }), NOW)).toBe('provian');
    expect(isPrGateRepository(String(ours.id))).toBe(false); expect(prGateKey(ours.id)).toBe('provian');
    for (const bad of ['0', '01', '1.5', '-1', '1e3', 'foreign', '__proto__', '99999999999999999']) expect(isPrGateRepository(bad)).toBe(false);
  });
  it('follows a rename, and a new repository under the old name inherits nothing', async () => {
    const { db, config, turnOn } = await setup();
    expect(await prGateForDelivery(db, delivery({}, { full_name: 'octo/renamed' }), NOW + 1)).toBe(KEY);
    expect(await findPrGateByName(db, 'Octo/Renamed')).toBe(KEY);
    expect(await findPrGateByName(db, `octo/repo${REPO}`)).toBeNull();
    // A second repository takes the name before we hear that the first gave it up.
    await turnOn(OTHER); const other = config(OTHER);
    await savePrGateConfig(db, { repoId: OTHER, fullName: 'octo/renamed', ownerId: OWNER, installationId: INSTALL, private: false },
      { enabled: true, burnAtomic: BigInt(other.burn_atomic), exemptBots: [], reviewers: [] }, MAINTAINER, NOW + 2);
    expect(await findPrGateByName(db, 'octo/renamed')).toBe(OTHER_KEY);
    expect(config().name_key).toBeNull();
  });
  it('RED: GitHub answering with another repository’s PR is refused', async () => {
    const { deps, hub } = await setup(); hub.open(KEY, 1, { base: { ref: 'main', sha: 'f'.repeat(40), repo: { id: OTHER } } });
    await expect(issuePrGateChallenge(deps, KEY, 1)).rejects.toThrow('github_pr_binding_invalid');
  });
});

describe('the burn a maintainer may set', () => {
  it('takes whole or two-decimal amounts from the floor to the ceiling, and the ceiling is the one every client accepts', () => {
    const floor = 15n * PVT;
    expect(parsePrGateBurn('15', floor)).toBe(floor); expect(parsePrGateBurn('22.5', floor)).toBe(225n * PVT / 10n);
    expect(parsePrGateBurn('500', floor)).toBe(500n * PVT);
    for (const bad of ['14.99', '500.01', '0', '-20', '1e2', '20.001', '020', ' 20', '', 'NaN', 20, null, undefined]) expect(parsePrGateBurn(bad, floor)).toBeNull();
    expect(PR_GATE_MAX_BURN_ATOMIC).toBe(BURN_FLOOR_MAX_ATOMIC); expect(CHALLENGE_MINIMUM_BURN_MAX_ATOMIC).toBe(BURN_FLOOR_MAX_ATOMIC);
  });
  it('a floor raised later lifts a lower price, so the relay never refuses the amount the challenge names', async () => {
    const { deps, hub, fake } = await setup(15n * PVT); hub.open(KEY, 1);
    fake.store.set('burn_floor_policy/presentation_reputation', { floor_atomic: (30n * PVT).toString() });
    expect((await issuePrGateChallenge(deps, KEY, 1)).require?.minimum_burn_atomic).toBe((30n * PVT).toString());
  });
});

describe('the daily sweep', () => {
  it('RED: one repository’s failure does not stop another, and the work is bounded', async () => {
    const { deps, hub, turnOn, config } = await setup(); await turnOn(OTHER);
    hub.repo(KEY).broken = new GitHubPrApiError(404);
    for (let n = 1; n <= PR_GATE_SWEEP.pullsPerRepository + 5; n++) hub.open(OTHER_KEY, n);
    const swept = await sweepPrGates(deps, jest.fn(async () => undefined));
    expect(swept).toEqual({ checked: PR_GATE_SWEEP.pullsPerRepository, failed: 1 });
    expect([...hub.repo(OTHER_KEY).prs.values()].filter((p) => p.state === 'closed')).toHaveLength(PR_GATE_SWEEP.pullsPerRepository);
    expect(config().sweep_after).toBe(deps.now!());
  });
  it('takes a fixed number of repositories a day, the longest waiting first', async () => {
    const { deps, hub, turnOn } = await setup();
    for (let i = 1; i <= PR_GATE_SWEEP.repositories + 5; i++) await turnOn(6000000 + i, 25n * PVT, NOW + i);
    await sweepPrGates(deps, jest.fn(async () => undefined));
    const listed = () => (hub.api.call as jest.Mock).mock.calls.filter((c) => /^\d+$/.test(c[0]) && String(c[2]).startsWith('/pulls?')).map((c) => c[0]);
    expect(listed()).toHaveLength(PR_GATE_SWEEP.repositories); expect(listed()[0]).toBe(KEY);
    await sweepPrGates({ ...deps, now: () => NOW + 120_000 }, jest.fn(async () => undefined));
    expect(new Set(listed()).size).toBe(PR_GATE_SWEEP.repositories + 6);
  });
  it('finishes a burn whose task was lost, and stops looking where the App is gone', async () => {
    const { deps, db, hub, gate, turnOn, config } = await setup(); const pr = hub.open(KEY, 1); await syncPrGate(deps, KEY, 1);
    await acceptPrGatePresentation(deps, KEY, 1, await tokenFor(deps, KEY, 1));
    await applyPrGateInstallationEvent(db, 'installation', { action: 'deleted', installation: { id: INSTALL } }, NOW + 1);
    await sweepPrGates(deps, jest.fn(async () => undefined));
    expect(gate()?.reopen_due).toBe(false); expect(pr.state).toBe('closed'); expect(config().due_after).toBeNull();
    await turnOn(REPO, 25n * PVT, NOW + 62_000); gate()!.reopen_due = true; config().due_after = NOW;
    await sweepPrGates(deps, jest.fn(async () => undefined));
    expect(pr.state).toBe('open');
  });
  it('RED: stuck burns on one repository keep neither its own later ones, nor another’s burn or open PRs, from being checked', async () => {
    const { deps, fake, hub, turnOn, config } = await setup(); await turnOn(OTHER);
    const stuck = PR_GATE_SWEEP.duePerRepository + 3; const cleared = { burn_id: BURN, presenter_id: WALLET, amount_atomic: '1', at: NOW, token_sha256: 'x', price_atomic: '1' };
    const due = (key: PrGateRepository, n: number, last = false) => {
      hub.open(key, n, { state: 'closed', closed_by: { type: 'Bot', login: 'provian-git-witness[bot]' }, ...(last ? {} : { head: { sha: 'zz' } }) });
      fake.store.set(`${PR_GATES_COLLECTION}/${prGateId(key, n)}`, { repository: key, number: n, author_id: String(AUTHOR), cleared, reopen_due: true });
    };
    // The first repository's burns all fail; the very last one there would succeed.
    for (let n = 1; n <= stuck; n++) due(KEY, n, n === stuck);
    due(OTHER_KEY, 1, true); hub.open(OTHER_KEY, 2);
    config().due_after = NOW - 2; config(OTHER).due_after = NOW - 1;
    const enqueue = jest.fn(async () => undefined);
    const swept = await sweepPrGates(deps, enqueue);
    expect(swept.failed).toBe(PR_GATE_SWEEP.duePerRepository);
    expect(hub.repo(OTHER_KEY).prs.get(1)?.state).toBe('open'); expect(hub.repo(OTHER_KEY).prs.get(2)?.state).toBe('closed');
    expect(config(OTHER).due_after).toBeNull(); expect(config().due_after).toBe(deps.now!());
    expect(hub.repo(KEY).prs.get(stuck)?.state).toBe('closed');
    await sweepPrGates({ ...deps, now: () => NOW + 120_000 }, enqueue);
    expect(hub.repo(KEY).prs.get(stuck)?.state).toBe('open');
  });
  it('RED: time spent on waiting burns is not taken from the check of open PRs', async () => {
    const { deps, fake, hub, turnOn, config } = await setup(); await turnOn(OTHER); const pr = hub.open(OTHER_KEY, 1);
    for (let n = 1; n <= 3; n++) fake.store.set(`${PR_GATES_COLLECTION}/${prGateId(KEY, n)}`, { repository: KEY, number: n, reopen_due: true, cleared: { at: NOW } });
    config().due_after = NOW;
    let clock = 1_000_000; const time = jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const call = hub.api.call; const tried: number[] = [];
    const api: PrGateApi = { call: async (key, method, suffix, body) => {
      if (key === KEY && /^\/pulls\/\d+$/.test(suffix)) { tried.push(1); clock += PR_GATE_SWEEP.dueBudgetMs + PR_GATE_SWEEP.budgetMs; throw new Error('slow'); }
      return call(key, method, suffix, body);
    } };
    try { await sweepPrGates({ ...deps, api }, jest.fn(async () => undefined)); } finally { time.mockRestore(); }
    expect(tried).toHaveLength(1); expect(pr.state).toBe('closed');
  });
});
