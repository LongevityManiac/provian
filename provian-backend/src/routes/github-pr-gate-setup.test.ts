import express from 'express';
import request from 'supertest';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { PR_GATE_REPOSITORIES, type PrGateInstallation, type PrGateSetupApi } from '../core/witnesses/github-pr-api';
import { PR_GATE_CONFIGS_COLLECTION } from '../core/witnesses/github-pr-gate-config';
import { GITHUB_MAINTAINER_SESSIONS_COLLECTION, MAINTAINER_SESSION_MS } from '../core/witnesses/github-pr-gate-setup';
import { createGitHubPrGateSetupRouter } from './github-pr-gate-setup';

const prior = process.env.GITHUB_PR_GATE_ENABLED;
beforeEach(() => { process.env.GITHUB_PR_GATE_ENABLED = 'true'; });
afterAll(() => { if (prior === undefined) delete process.env.GITHUB_PR_GATE_ENABLED; else process.env.GITHUB_PR_GATE_ENABLED = prior; });

const REPO = 5550001;
function setup() {
  const fake = createFakeFirestore(); let clock = 1798700000000; let approved = true;
  const person = { id: 41, login: 'maintainer' };
  let installed: PrGateInstallation | null = { installationId: 77, repoId: REPO, fullName: 'octo/thing', ownerId: 900, private: false };
  const access: Record<string, Record<string, unknown>> = {
    maintainer: { permission: 'write', role_name: 'maintain', user: { id: 41, login: 'maintainer' } },
    writer: { permission: 'write', role_name: 'write', user: { id: 42, login: 'writer' } },
    reader: { permission: 'read', role_name: 'read', user: { id: 43, login: 'reader' } },
  };
  const api: PrGateSetupApi = {
    installation: jest.fn(async (owner: string, name: string) => installed && `${owner}/${name}`.toLowerCase() === installed.fullName ? installed : null),
    call: jest.fn(async (_repo: string, _method: string, suffix: string) => access[suffix.split('/')[2]] ?? { permission: 'none', user: null }),
  };
  const github = jest.fn(async (_method: string, path: string) => {
    if (path === '/login/device/code') return { device_code: 'secret-device-code', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 };
    if (path === '/login/oauth/access_token') return approved ? { access_token: 'gho_secret' } : { error: 'authorization_pending' };
    if (path === '/user') return { ...person };
    throw new Error(`unexpected ${path}`);
  });
  const limits: string[] = []; const refused = new Set<string>();
  const app = express(); app.use(express.json());
  app.use('/s', createGitHubPrGateSetupRouter(fake as unknown as Firestore, { checkRateLimitStrict: async (key) => { limits.push(key); return { allowed: !refused.has(key) }; } },
    { api, request: github as never, now: () => clock, env: { TOKEN_SIGNING_SECRET: 's'.repeat(40) } as NodeJS.ProcessEnv }));
  const signIn = async (login = 'maintainer', id = 41): Promise<string> => {
    Object.assign(person, { login, id });
    const { body } = await request(app).post('/s/sign-in'); clock += 6000;
    await request(app).get('/s/sign-in').set('Authorization', `Bearer ${body.session}`);
    return body.session as string;
  };
  const put = (session: string, body: object, path = '/s/repos/octo/thing') => request(app).put(path).set('Authorization', `Bearer ${session}`).send(body);
  return { fake, app, api, access, limits, refused, signIn, put, pass: (ms: number) => { clock += ms; }, now: () => clock,
    approve: (v: boolean) => { approved = v; }, install: (v: PrGateInstallation | null) => { installed = v; },
    config: () => fake.store.get(`${PR_GATE_CONFIGS_COLLECTION}/${REPO}`) };
}

it('a maintainer signs in with GitHub, turns the gate on, changes the burn, and turns it off', async () => {
  const t = setup(); const session = await t.signIn();
  const before = await request(t.app).get('/s/repos/octo/thing').set('Authorization', `Bearer ${session}`);
  expect(before.body).toMatchObject({ repository: 'octo/thing', enabled: false, burn_pvt: null, minimum_burn_pvt: '15', maximum_burn_pvt: '500' });
  expect(t.config()).toBeUndefined();
  const on = await t.put(session, { enabled: true, burn_pvt: '22.5', exempt_bots: ['Dependabot[bot]'] });
  expect(on.body).toMatchObject({ enabled: true, burn_pvt: '22.5', exempt_bots: ['dependabot[bot]'], reviewers: ['maintainer'], set_by: 'maintainer' });
  const enabledAt = t.config()?.enabled_at;
  t.pass(1000);
  expect((await t.put(session, { enabled: true, burn_pvt: '40', reviewers: ['writer'] })).body).toMatchObject({ burn_pvt: '40', reviewers: ['writer'], exempt_bots: ['dependabot[bot]'] });
  expect(t.config()?.enabled_at).toBe(enabledAt); // a new price is not a new start
  expect((await t.put(session, { enabled: false })).body).toMatchObject({ enabled: false, burn_pvt: '40' });
  expect(t.config()).toMatchObject({ enabled: false, off_reason: 'maintainer', sweep_after: null });
});

it('RED: someone GitHub does not list as a maintainer can neither read nor change it, and learns only one answer', async () => {
  const t = setup();
  for (const [login, id] of [['writer', 42], ['reader', 43], ['stranger', 44], ['maintainer', 666]] as const) {
    const session = await t.signIn(login, id);
    for (const answer of [await t.put(session, { enabled: true, burn_pvt: '25' }), await request(t.app).get('/s/repos/octo/thing').set('Authorization', `Bearer ${session}`),
      await t.put(session, { enabled: true, burn_pvt: '25' }, '/s/repos/octo/missing')]) {
      expect(answer.status).toBe(404);
      expect(answer.body).toEqual({ error: 'app_not_installed_or_not_a_maintainer', install_url: 'https://github.com/apps/provian-git-witness/installations/new' });
    }
  }
  expect(t.config()).toBeUndefined();
});

it('RED: rights are asked for each time, so someone who lost them cannot use a live session', async () => {
  const t = setup(); const session = await t.signIn();
  expect((await t.put(session, { enabled: true, burn_pvt: '25' })).status).toBe(200);
  t.access.maintainer = { permission: 'write', role_name: 'write', user: { id: 41, login: 'maintainer' } };
  expect((await t.put(session, { enabled: false })).status).toBe(404);
  expect(t.config()?.enabled).toBe(true);
});

it('RED: no session, an unapproved one, an expired one, and a withdrawn authorization are refused', async () => {
  const t = setup();
  expect((await t.put('', { enabled: true, burn_pvt: '25' })).status).toBe(401);
  expect((await t.put('f'.repeat(64), { enabled: true, burn_pvt: '25' })).status).toBe(401);
  t.approve(false); const waiting = await t.signIn();
  expect((await t.put(waiting, { enabled: true, burn_pvt: '25' })).status).toBe(401);
  t.approve(true); const old = await t.signIn(); t.pass(MAINTAINER_SESSION_MS);
  expect((await t.put(old, { enabled: true, burn_pvt: '25' })).status).toBe(401);
  const session = await t.signIn(); t.fake.store.set('github_identity_revocations_v1/41', { revoked_at: t.now() });
  expect((await t.put(session, { enabled: true, burn_pvt: '25' })).status).toBe(401);
  expect(t.api.installation).not.toHaveBeenCalled(); expect(t.config()).toBeUndefined();
});

it('RED: a completed install callback on file for this repository gives nobody a say', async () => {
  const t = setup();
  t.fake.store.set('service_installs/any', { provider: 'github', installation_id: '77', user_id: 'attacker', revoked_at: null });
  t.fake.store.set('github_connect_pending/any', { user_id: 'attacker', installation_id: '77', status: 'completed' });
  expect((await t.put(await t.signIn('stranger', 44), { enabled: true, burn_pvt: '25' })).status).toBe(404);
  expect(t.config()).toBeUndefined();
});

it('RED: Provian’s own repositories, a private one, and values out of range are refused', async () => {
  const t = setup(); const session = await t.signIn();
  for (const body of [{ enabled: true }, { enabled: true, burn_pvt: '14.99' }, { enabled: true, burn_pvt: '500.01' }, { enabled: true, burn_pvt: 25 }, { enabled: 'yes', burn_pvt: '25' },
    { enabled: true, burn_pvt: '25', exempt_bots: ['a person'] }, { enabled: true, burn_pvt: '25', exempt_bots: ['x[bot]y'] }, { enabled: true, burn_pvt: '25', reviewers: ['reader'] }, { enabled: true, burn_pvt: '25', reviewers: ['../x'] }]) {
    expect((await t.put(session, body)).status).toBe(400);
  }
  t.install({ installationId: 77, repoId: REPO, fullName: 'octo/thing', ownerId: 900, private: true });
  expect((await t.put(session, { enabled: true, burn_pvt: '25' })).body.error).toBe('private_repository');
  t.install({ installationId: 77, repoId: PR_GATE_REPOSITORIES.provian.id, fullName: 'octo/thing', ownerId: 900, private: false });
  expect((await t.put(session, { enabled: true, burn_pvt: '15' })).body.error).toBe('gate_is_fixed_here');
  expect([...t.fake.store.keys()].some((k) => k.startsWith(PR_GATE_CONFIGS_COLLECTION))).toBe(false);
});

it('a new owner starts from nothing: the former owner’s burn and lists do not carry over', async () => {
  const t = setup(); const session = await t.signIn();
  await t.put(session, { enabled: true, burn_pvt: '25', exempt_bots: ['x[bot]'] });
  t.install({ installationId: 88, repoId: REPO, fullName: 'octo/thing', ownerId: 901, private: false });
  expect((await request(t.app).get('/s/repos/octo/thing').set('Authorization', `Bearer ${session}`)).body.enabled).toBe(false);
  expect((await t.put(session, { enabled: true })).status).toBe(400);
  expect((await t.put(session, { enabled: true, burn_pvt: '30' })).body).toMatchObject({ exempt_bots: [], burn_pvt: '30' });
});

it('stores neither the session, the device code nor GitHub’s token, and limits sign-ins', async () => {
  const t = setup(); const session = await t.signIn();
  const stored = JSON.stringify([...t.fake.store.entries()]);
  expect([...t.fake.store.keys()].filter((k) => k.startsWith(GITHUB_MAINTAINER_SESSIONS_COLLECTION))).toHaveLength(1);
  for (const secret of [session, 'secret-device-code', 'gho_secret']) expect(stored).not.toContain(secret);
  expect(t.limits.some((k) => k.startsWith('pr-gate-sign-in:ip:'))).toBe(true); expect(t.limits).toContain('pr-gate-sign-in:all');
});

it('RED: answers nothing while its limiter is unavailable or the gate is off', async () => {
  const app = express();
  app.use('/s', createGitHubPrGateSetupRouter(createFakeFirestore() as unknown as Firestore, { checkRateLimitStrict: async () => ({ allowed: false, error: 'rate_limit_unavailable' }) }, {}));
  expect((await request(app).post('/s/sign-in')).status).toBe(503);
  process.env.GITHUB_PR_GATE_ENABLED = 'false';
  expect((await request(setup().app).post('/s/sign-in')).status).toBe(503);
});

it('RED: one account cannot use up the App’s own allowance, and all accounts together have a limit too', async () => {
  const t = setup(); const session = await t.signIn();
  const read = (s: string) => request(t.app).get('/s/repos/octo/thing').set('Authorization', `Bearer ${s}`);
  expect((await read(session)).status).toBe(200);
  expect(t.limits).toEqual(expect.arrayContaining(['pr-gate-setup:account:41', 'pr-gate-setup:lookups']));
  // The count is the account's, so a new session or address starts no new one.
  t.refused.add('pr-gate-setup:account:41'); const asked = jest.mocked(t.api.installation).mock.calls.length;
  for (const s of [session, await t.signIn()]) { expect((await read(s)).status).toBe(429); expect((await t.put(s, { enabled: true, burn_pvt: '25' })).status).toBe(429); }
  expect(t.api.installation).toHaveBeenCalledTimes(asked); expect(t.config()).toBeUndefined();
  expect((await read(await t.signIn('writer', 42))).status).toBe(404);
  t.refused.add('pr-gate-setup:lookups');
  expect((await read(await t.signIn('writer', 42))).status).toBe(429);
});

it('takes a bot whose login has no [bot] ending', async () => {
  const t = setup();
  expect((await t.put(await t.signIn(), { enabled: true, burn_pvt: '25', exempt_bots: ['Copilot', 'dependabot[bot]'] })).body.exempt_bots).toEqual(['copilot', 'dependabot[bot]']);
});
