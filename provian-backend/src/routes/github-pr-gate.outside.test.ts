import express from 'express';
import request from 'supertest';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { PR_GATE_CONFIGS_COLLECTION, savePrGateConfig } from '../core/witnesses/github-pr-gate-config';
import { GitHubPrApiError, PR_GATE_REPOSITORIES } from '../core/witnesses/github-pr-api';
import { createGitHubPrGateRouter } from './github-pr-gate';

const prior = process.env.GITHUB_PR_GATE_ENABLED;
beforeEach(() => { process.env.GITHUB_PR_GATE_ENABLED = 'true'; });
afterAll(() => { if (prior === undefined) delete process.env.GITHUB_PR_GATE_ENABLED; else process.env.GITHUB_PR_GATE_ENABLED = prior; });
const REPO = 5550001;

async function setup() {
  const fake = createFakeFirestore(); let name = 'octo/thing'; let hidden = false; let missing = false; const refused = new Set<string>(); const by = { id: '41', login: 'm' };
  await savePrGateConfig(fake as unknown as Firestore, { repoId: REPO, fullName: name, ownerId: 9, installationId: 7, private: false },
    { enabled: true, burnAtomic: 225n * 10n ** 17n, exemptBots: [], reviewers: [by] }, by, 1000);
  const api = { call: jest.fn(async (_repo: string, _method: string, suffix: string) => {
    if (suffix === '') return { id: REPO, full_name: name, private: hidden };
    if (missing) throw new GitHubPrApiError(404);
    if (suffix.startsWith('/collaborators/')) return { permission: 'read', user: { id: 5, login: 'dev' } };
    return { number: 4, user: { id: 5, login: 'dev', type: 'User' }, head: { sha: 'a'.repeat(40) }, base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: REPO, full_name: name, private: hidden } }, state: 'closed', created_at: '2026-12-30T00:00:00Z' };
  }) };
  const app = express(); app.use(express.json()); const limits: string[] = [];
  app.use('/g', createGitHubPrGateRouter(fake as never, { checkRateLimit: async (key: string) => { limits.push(key); return { allowed: ![...refused].some((r) => key.startsWith(r)) }; } } as never, { api }));
  return { app, api, fake, limits, refused, hide: (v: boolean) => { hidden = v; }, lose: () => { missing = true; }, rename: (v: string) => { name = v; } };
}

it('answers by owner/name and by id with the maintainers’ price, reading GitHub without writing to it', async () => {
  const { app, api, limits } = await setup();
  for (const path of ['/g/octo/thing/4', `/g/${REPO}/4`]) {
    const res = await request(app).get(path);
    expect(res.status).toBe(200); expect(res.body).toEqual({ cleared: false, minimum_burn_atomic: '22500000000000000000', minimum_burn_pvt: '22.5' });
  }
  expect(api.call.mock.calls.every((c) => c[1] === 'GET')).toBe(true);
  // Two people looking at once cost GitHub one look, counted against the installation.
  expect(api.call).toHaveBeenCalledTimes(2);
  expect(limits.filter((k) => k === 'pr-gate-calls:status:7')).toHaveLength(2);
  // Both challenge paths reach the challenge handler, not the status one.
  for (const path of ['/g/octo/thing/4/challenge', `/g/${REPO}/4/challenge`]) expect((await request(app).get(path)).body.error).toBe('github_events_invalid');
});

it('RED: a repository nobody turned the gate on for is not found, without asking GitHub', async () => {
  const { app, api } = await setup();
  for (const path of ['/g/octo/other/4', '/g/42/4', `/g/${PR_GATE_REPOSITORIES.provian.id}/4`, '/g/octo/thing/0', '/g/octo/..%2Fthing/4']) expect((await request(app).get(path)).status).toBe(404);
  expect(api.call).not.toHaveBeenCalled();
});

it('RED: a name GitHub has given to another repository no longer reaches this gate', async () => {
  const { app, rename } = await setup(); rename('octo/moved');
  expect((await request(app).get('/g/octo/thing/4')).status).toBe(404);
  expect((await request(app).get(`/g/${REPO}/4`)).status).toBe(200);
});

it('RED: looking at the gate can neither spend the installation’s allowance nor stop a burn from being presented', async () => {
  const { app, api, refused, limits } = await setup();
  for (const spent of ['pr-gate-calls:status:7', 'pr-gate-calls:7:ip:']) {
    refused.clear(); refused.add(spent);
    expect((await request(app).get('/g/octo/thing/4')).body).toEqual({ error: 'rate_limited' });
  }
  expect(api.call).not.toHaveBeenCalled();
  // Everything a stranger's looks can use up is gone; the holder of a token is still heard, and refused only for the token.
  refused.clear(); for (const all of ['pr-gate:', 'pr-gate-calls:', 'pr-gate-look-sync:']) refused.add(all);
  expect((await request(app).get('/g/octo/thing/4')).status).toBe(429);
  const res = await request(app).post('/g/octo/thing/4/present').send({ token: 'x' });
  expect(res.status).toBe(403); expect(res.body.error).toBe('reputation_presentation_required');
  expect(limits.filter((k) => k.startsWith(`pr-gate-present:${REPO}:4:`))).toHaveLength(1); expect(api.call).not.toHaveBeenCalled();
  // Each token has its own count.
  refused.add(limits.at(-1)!);
  expect((await request(app).post('/g/octo/thing/4/present').send({ token: 'x' })).status).toBe(429);
  expect((await request(app).post('/g/octo/thing/4/present').send({ token: 'y' })).status).toBe(403);
});

it('RED: a repository GitHub says is private is not found, by any path, and is remembered', async () => {
  for (const [path, lost] of [['/g/octo/thing/4', false], [`/g/${REPO}/4/challenge`, false], ['/g/octo/thing/99', true]] as const) {
    const { app, api, hide, lose, fake } = await setup(); hide(true); if (lost) lose();
    const res = await request(app).get(path);
    expect(res.status).toBe(404); expect(res.body).toEqual({ error: 'gate_not_found' });
    expect(fake.store.get(`${PR_GATE_CONFIGS_COLLECTION}/${REPO}`)?.private).toBe(true);
    const asked = api.call.mock.calls.length;
    expect((await request(app).get(`/g/${REPO}/4`)).body).toEqual({ error: 'gate_not_found' }); expect(api.call).toHaveBeenCalledTimes(asked);
  }
  const { app, lose } = await setup(); lose();
  expect((await request(app).get('/g/octo/thing/99')).body).toEqual({ error: 'pr_not_found' });
});
