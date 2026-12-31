import crypto from 'crypto';
import dns from 'dns/promises';
import { EventEmitter } from 'events';
import https from 'https';
import { GitHubPrApi, gitHubRateLimitWaitMs } from './github-pr-api';

const pem = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const env = { GITHUB_APP_PRIVATE_KEY: pem } as unknown as NodeJS.ProcessEnv;
interface Sent { method: string; path: string; authorization: string; body: unknown }
/** GitHub at the socket: `answer` maps a request to a status and body. */
function github(answer: (sent: Sent) => [number, unknown, Record<string, string>?]): Sent[] {
  const sent: Sent[] = [];
  jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '140.82.112.5', family: 4 }] as never);
  jest.spyOn(https, 'request').mockImplementation(((options: { method: string; path: string; headers: Record<string, string> }, done: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: (bytes?: Buffer) => void };
    req.end = (bytes) => {
      const one = { method: options.method, path: options.path, authorization: options.headers.authorization, body: bytes ? JSON.parse(bytes.toString()) as unknown : undefined };
      sent.push(one); const [status, body, headers = {}] = answer(one);
      const res = Object.assign(new EventEmitter(), { statusCode: status, headers }); done(res);
      res.emit('data', Buffer.from(JSON.stringify(body))); res.emit('end');
    };
    return req;
  }) as never);
  return sent;
}
const until = new Date(Date.now() + 3_600_000).toISOString();
const repository = { id: 5550001, full_name: 'octo/thing', private: false, owner: { id: 9 } };
afterEach(() => { jest.restoreAllMocks(); });

it('reaches an outside repository by id with a token for that repository alone, which cannot write its contents', async () => {
  const sent = github((r) => r.path.endsWith('/access_tokens') ? [201, { token: 't1', expires_at: until, repositories: [repository] }] : [200, { ok: true }]);
  const api = new GitHubPrApi(env, async () => 77);
  await api.call('5550001', 'GET', '/pulls/4'); await api.call('5550001', 'PATCH', '/pulls/4', { state: 'closed' });
  expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual(['POST /app/installations/77/access_tokens', 'GET /repositories/5550001/pulls/4', 'PATCH /repositories/5550001/pulls/4']);
  expect(sent[0].body).toEqual({ repository_ids: [5550001], permissions: { checks: 'write', pull_requests: 'write', metadata: 'read', contents: 'read' } });
  expect(sent[1].authorization).toBe('Bearer t1');
});
it('RED: no installation on file, or a token for another repository, sends nothing to the repository', async () => {
  const sent = github(() => [201, { token: 't1', expires_at: until, repositories: [{ ...repository, id: 8 }] }]);
  await expect(new GitHubPrApi(env).call('5550001', 'GET', '/pulls/4')).rejects.toThrow('github_installation_missing');
  expect(sent).toHaveLength(0);
  await expect(new GitHubPrApi(env, async () => 77).call('5550001', 'GET', '/pulls/4')).rejects.toThrow('github_token_unavailable');
  expect(sent).toHaveLength(1);
});
it('RED: a token GitHub refuses after an uninstall is not used again', async () => {
  const sent = github((r) => r.path.endsWith('/access_tokens') ? [201, { token: 't1', expires_at: until, repositories: [repository] }] : [401, {}]);
  const api = new GitHubPrApi(env, async () => 77);
  await expect(api.call('5550001', 'GET', '/pulls/4')).rejects.toThrow('401'); await expect(api.call('5550001', 'GET', '/pulls/4')).rejects.toThrow('401');
  expect(sent.filter((s) => s.path.endsWith('/access_tokens'))).toHaveLength(2);
});
it('describes an installation from GitHub’s answers, and only for the exact repository asked about', async () => {
  let listed: Record<string, unknown> = repository; let suspended: string | null = null; let status = 200;
  const sent = github((r) => r.path.endsWith('/installation') ? [status, { id: 77, suspended_at: suspended }] : [201, { token: 't1', expires_at: until, repositories: [listed] }]);
  const api = new GitHubPrApi(env);
  expect(await api.installation('Octo', 'Thing')).toEqual({ installationId: 77, repoId: 5550001, fullName: 'octo/thing', ownerId: 9, private: false });
  expect(sent[1].body).toMatchObject({ repositories: ['Thing'] });
  listed = { ...repository, full_name: 'octo/elsewhere' }; expect(await api.installation('octo', 'thing')).toBeNull();
  listed = repository; suspended = until; expect(await api.installation('octo', 'thing')).toBeNull();
  suspended = null; status = 404; expect(await api.installation('octo', 'thing')).toBeNull();
  const before = sent.length;
  for (const [owner, name] of [['octo', '..'], ['octo', 'a/b'], ['../x', 'y'], ['octo', 'a?b']]) expect(await api.installation(owner, name)).toBeNull();
  expect(sent).toHaveLength(before);
});
it('our own repositories keep their path by name and their merge permission', async () => {
  const sent = github((r) => r.path.endsWith('/installation') ? [200, { id: 5, account: { id: 229043875 } }] : r.path.endsWith('/access_tokens') ? [201, { token: 't', expires_at: until }] : [200, {}]);
  await new GitHubPrApi(env).call('provian', 'GET', '/pulls/4');
  expect(sent.map((s) => s.path)).toEqual(['/repos/LongevityManiac/provian/installation', '/app/installations/5/access_tokens', '/repos/LongevityManiac/provian/pulls/4']);
  expect(sent[1].body).toEqual({ repository_ids: [1447355401], permissions: { checks: 'write', pull_requests: 'write', contents: 'write', metadata: 'read' } });
});
it('tells a rate limit, which passes, from a refusal, which does not', () => {
  const now = 1_798_700_000_000; const reset = String(now / 1000 + 90);
  expect(gitHubRateLimitWaitMs(403, { 'retry-after': '30' }, '', now)).toBe(30_000);
  expect(gitHubRateLimitWaitMs(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }, '', now)).toBe(90_000);
  expect(gitHubRateLimitWaitMs(403, { 'x-ratelimit-remaining': '4000' }, '{"message":"You have exceeded a secondary rate limit"}', now)).toBe(60_000);
  expect(gitHubRateLimitWaitMs(429, {}, '', now)).toBe(60_000);
  expect(gitHubRateLimitWaitMs(429, { 'retry-after': '999999' }, '', now)).toBe(3_600_000);
  expect(gitHubRateLimitWaitMs(403, { 'x-ratelimit-remaining': '4000', 'x-ratelimit-reset': reset }, '{"message":"Resource not accessible by integration"}', now)).toBeNull();
  expect(gitHubRateLimitWaitMs(404, { 'retry-after': '30' }, '', now)).toBeNull();
});
it('RED: while GitHub rate-limits one outside repository nothing more is sent for it, and others still work', async () => {
  let limited = true;
  const sent = github((r) => r.path.endsWith('/access_tokens') ? [201, { token: 't1', expires_at: until, repositories: [{ ...repository, id: (r.body as { repository_ids: number[] }).repository_ids[0] }] }]
    : limited && r.path.includes('5550001') ? [403, {}, { 'retry-after': '60' }] : [200, { ok: true }]);
  const api = new GitHubPrApi(env, async () => 77);
  await expect(api.call('5550001', 'GET', '/pulls/4')).rejects.toMatchObject({ status: 403, retryAfterMs: 60_000 });
  const before = sent.length; limited = false;
  await expect(api.call('5550001', 'GET', '/pulls/4')).rejects.toMatchObject({ status: 429 });
  expect(sent).toHaveLength(before);
  expect(await api.call('5550002', 'GET', '/pulls/4')).toEqual({ ok: true });
  const later = Date.now() + 61_000; jest.spyOn(Date, 'now').mockReturnValue(later);
  expect(await api.call('5550001', 'GET', '/pulls/4')).toEqual({ ok: true });
});
it('RED: a rate limit on the App itself is not reported as “not installed”', async () => {
  github(() => [403, {}, { 'x-ratelimit-remaining': '0' }]);
  await expect(new GitHubPrApi(env).installation('octo', 'thing')).rejects.toMatchObject({ status: 403, retryAfterMs: 60_000 });
});
