import express from 'express';
import request from 'supertest';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { savePrGateConfig } from '../core/witnesses/github-pr-gate-config';
import { PR_GATE_REPOSITORIES } from '../core/witnesses/github-pr-api';
import { createGitHubPrGateRouter } from './github-pr-gate';

const prior = process.env.GITHUB_PR_GATE_ENABLED;
beforeEach(() => { process.env.GITHUB_PR_GATE_ENABLED = 'true'; });
afterAll(() => { if (prior === undefined) delete process.env.GITHUB_PR_GATE_ENABLED; else process.env.GITHUB_PR_GATE_ENABLED = prior; });
const REPO = 5550001;

async function setup() {
  const fake = createFakeFirestore(); let name = 'octo/thing'; const by = { id: '41', login: 'm' };
  await savePrGateConfig(fake as unknown as Firestore, { repoId: REPO, fullName: name, ownerId: 9, installationId: 7, private: false },
    { enabled: true, burnAtomic: 225n * 10n ** 17n, exemptBots: [], reviewers: [by] }, by, 1000);
  const api = { call: jest.fn(async (_repo: string, _method: string, suffix: string) => {
    if (suffix === '') return { id: REPO, full_name: name };
    if (suffix.startsWith('/collaborators/')) return { permission: 'read', user: { id: 5, login: 'dev' } };
    return { number: 4, user: { id: 5, login: 'dev', type: 'User' }, head: { sha: 'a'.repeat(40) }, base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: REPO } }, state: 'closed', created_at: '2026-12-30T00:00:00Z' };
  }) };
  const app = express(); app.use(express.json()); const limits: string[] = [];
  app.use('/g', createGitHubPrGateRouter(fake as never, { checkRateLimit: async (key: string) => { limits.push(key); return { allowed: true }; } } as never, { api }));
  return { app, api, limits, rename: (v: string) => { name = v; } };
}

it('answers by owner/name and by id with the maintainers’ price, reading GitHub without writing to it', async () => {
  const { app, api, limits } = await setup();
  for (const path of ['/g/octo/thing/4', `/g/${REPO}/4`]) {
    const res = await request(app).get(path);
    expect(res.status).toBe(200); expect(res.body).toEqual({ cleared: false, minimum_burn_atomic: '22500000000000000000', minimum_burn_pvt: '22.5' });
  }
  expect(api.call.mock.calls.every((c) => c[1] === 'GET')).toBe(true);
  expect(limits).toContain(`pr-gate:repo:${REPO}`);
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
