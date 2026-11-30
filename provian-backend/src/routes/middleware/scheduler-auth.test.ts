import fs from 'fs';
import path from 'path';
import type { Request } from 'express';
import {
  createSchedulerAuthenticator,
  EXPECTED_SCHEDULER_EMAIL,
  OPS_RUNTIME_EMAIL,
  schedulerOidcAudiences,
  type IdTokenVerifier,
} from './scheduler-auth';

const GOOD_TOKEN = 'good.oidc.token';
const SECRET = 'a-static-scheduler-secret-value';

function verifier(email: string | null = EXPECTED_SCHEDULER_EMAIL, emailVerified = true): IdTokenVerifier & { verifyIdToken: jest.Mock } {
  return {
    verifyIdToken: jest.fn(async ({ idToken }: { idToken: string; audience: string[] }) => {
      if (idToken !== GOOD_TOKEN) throw new Error('Wrong number of segments in token');
      return { getPayload: () => ({ email: email ?? undefined, email_verified: emailVerified }) };
    }),
  };
}

function req(headers: Record<string, string>): Request {
  return { headers } as unknown as Request;
}

let savedSecret: string | undefined;
beforeEach(() => { savedSecret = process.env.SCHEDULER_SECRET; process.env.SCHEDULER_SECRET = SECRET; });
afterEach(() => { if (savedSecret === undefined) delete process.env.SCHEDULER_SECRET; else process.env.SCHEDULER_SECRET = savedSecret; });

describe('scheduler authentication accepts only the scheduler OIDC identity', () => {
  it('accepts a verified token for the exact scheduler service account, bound to the audiences', async () => {
    const v = verifier();
    const auth = createSchedulerAuthenticator({ verifier: v, audiences: ['https://api.provian.ai', 'https://x.run.app'] });
    expect(await auth(req({ authorization: `Bearer ${GOOD_TOKEN}` }))).toBe(true);
    expect(v.verifyIdToken).toHaveBeenCalledWith({ idToken: GOOD_TOKEN, audience: ['https://api.provian.ai', 'https://x.run.app'] });
  });

  it('RED: the static x-scheduler-secret header alone is refused, even when it matches the deployed value', async () => {
    const refused = jest.fn();
    const auth = createSchedulerAuthenticator({ verifier: verifier(), audiences: ['https://api.provian.ai'], onRefused: refused });
    expect(await auth(req({ 'x-scheduler-secret': SECRET }))).toBe(false);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it('RED: a failed OIDC verification never falls through to the static secret', async () => {
    const auth = createSchedulerAuthenticator({ verifier: verifier(), audiences: ['https://api.provian.ai'] });
    expect(await auth(req({ authorization: 'Bearer forged', 'x-scheduler-secret': SECRET }))).toBe(false);
  });

  it('refuses a valid Google token for any other principal, and a token with no email', async () => {
    const other = createSchedulerAuthenticator({ verifier: verifier('someone@provian-ai.iam.gserviceaccount.com'), audiences: ['a'] });
    expect(await other(req({ authorization: `Bearer ${GOOD_TOKEN}` }))).toBe(false);
    const none = createSchedulerAuthenticator({ verifier: verifier(null), audiences: ['a'] });
    expect(await none(req({ authorization: `Bearer ${GOOD_TOKEN}` }))).toBe(false);
  });

  it('accepts the operator service runtime identity, which refreshes product answers and runs operator actions', async () => {
    const auth = createSchedulerAuthenticator({ verifier: verifier(OPS_RUNTIME_EMAIL), audiences: ['https://api.provian.ai'] });
    expect(await auth(req({ authorization: `Bearer ${GOOD_TOKEN}` }))).toBe(true);
  });

  it('RED: refuses an accepted identity whose email is not verified', async () => {
    const auth = createSchedulerAuthenticator({ verifier: verifier(EXPECTED_SCHEDULER_EMAIL, false), audiences: ['https://api.provian.ai'] });
    expect(await auth(req({ authorization: `Bearer ${GOOD_TOKEN}` }))).toBe(false);
  });

  it('refuses a missing or empty bearer', async () => {
    const auth = createSchedulerAuthenticator({ verifier: verifier(), audiences: ['a'] });
    expect(await auth(req({}))).toBe(false);
    expect(await auth(req({ authorization: 'Bearer ' }))).toBe(false);
    expect(await auth(req({ authorization: GOOD_TOKEN }))).toBe(false);
  });

  it('derives audiences from CLOUD_RUN_SERVICE_URL, defaulting to the public API origin', () => {
    expect(schedulerOidcAudiences({} as NodeJS.ProcessEnv)).toEqual(['https://api.provian.ai']);
    expect(schedulerOidcAudiences({ CLOUD_RUN_SERVICE_URL: 'https://a.run.app, https://api.provian.ai' } as NodeJS.ProcessEnv))
      .toEqual(['https://a.run.app', 'https://api.provian.ai']);
  });
});

describe('no relay code accepts the scheduler shared secret', () => {
  const SRC = path.resolve(__dirname, '../..');
  const FORBIDDEN = /SCHEDULER_SECRET|x-scheduler-secret/i;
  // The deployment manifest names the header only to refuse it inside a job definition.
  const ALLOWED = new Set([path.join(SRC, 'core/deployment/scheduler-manifest.ts')]);

  function productionSources(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) productionSources(full, out);
      else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && !full.includes('__test')) out.push(full);
    }
    return out;
  }

  it('finds no read of SCHEDULER_SECRET or the x-scheduler-secret header in any production source', () => {
    const files = productionSources(SRC);
    expect(files.length).toBeGreaterThan(500); // a pass over an empty population proves nothing
    expect(files).toContain(path.join(SRC, 'server.ts'));
    const offenders = files.filter((f) => !ALLOWED.has(f) && FORBIDDEN.test(fs.readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('negative control: the scan flags the previous fallback text', () => {
    expect(FORBIDDEN.test("const secret = req.headers['x-scheduler-secret'];")).toBe(true);
    expect(FORBIDDEN.test('safeSecretCompare(secret, process.env.SCHEDULER_SECRET)')).toBe(true);
  });
});
