/**
 * Per-IP limits key an IPv6 client by its /64, as the main pre-auth limiter does: one
 * subscriber is routinely handed a whole /64 and can use a fresh address per request, so a
 * full-address key gives that subscriber an unbounded number of buckets.
 */
import express from 'express';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import type { AgentBankDeps } from '../core/agent-bank/types';
import { mcpRateLimitBuckets } from './mcp';
import { createPresentRouter } from './present';
import { createAgentHaltsRouter } from './agent-halts';
import { createGitHubPrGateRouter } from './github-pr-gate';
import { createGitHubPrGateSetupRouter } from './github-pr-gate-setup';
import { createEarningProposalRouter } from './earning-proposals';
import { createWantsRouter } from './wants';
import { createEnterpriseRouter } from './enterprise';
import { createNotifyRouter } from './notify';
import { createCommunityRouter } from './community';
import { createPasskeyBackupRouter } from './passkey-backup';
import { createWalletHandoffRouter } from './wallet-qr-move';
import type { Firestore } from 'firebase-admin/firestore';
import type { RedisCache } from '../cache';

const SAME_64 = ['2001:db8:1:2::a', '2001:db8:1:2:ffff:ffff:ffff:fffe'];
const OTHER_64 = '2001:db8:1:3::a';

interface RecordingCache {
  keys: string[];
  checkRateLimit: (key: string) => Promise<{ allowed: boolean; current: number; limit: number }>;
  checkRateLimitStrict: (key: string) => Promise<{ allowed: boolean; current: number; limit: number }>;
}

/** A limiter that refuses every request and records the key it was asked about. */
function recordingCache(): RecordingCache {
  const keys: string[] = [];
  const refuse = async (key: string) => { keys.push(key); return { allowed: false, current: 1, limit: 1 }; };
  return { keys, checkRateLimit: refuse, checkRateLimitStrict: refuse };
}

const asRedis = (cache: RecordingCache): RedisCache => cache as unknown as RedisCache;
const noDb = {} as unknown as Firestore;

/** Sends one request from each of the two same-/64 addresses and one from another /64. */
async function keysFor(cache: RecordingCache, send: () => request.Test): Promise<string[]> {
  for (const ip of [...SAME_64, OTHER_64]) await send().set('X-Forwarded-For', ip);
  return cache.keys;
}

function expectSlash64(keys: string[], prefix: string): void {
  expect(keys).toEqual([`${prefix}2001:db8:1:2::/64`, `${prefix}2001:db8:1:2::/64`, `${prefix}2001:db8:1:3::/64`]);
}

function appFrom(router: express.Router, mount = '/'): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(mount, router);
  return app;
}

it('/mcp buckets two addresses of one /64 together, and a different /64 apart (negative control)', () => {
  const [a, b] = SAME_64.map((ip) => mcpRateLimitBuckets(ip, null)[0].key);
  expect(a).toBe('rl:mcp:2001:db8:1:2::/64');
  expect(b).toBe(a);
  expect(mcpRateLimitBuckets(OTHER_64, null)[0].key).not.toBe(a);
  expect(mcpRateLimitBuckets(SAME_64[1], 'pvn_live_x')[0].key).toBe('rl:mcp-ip:2001:db8:1:2::/64');
  expect(mcpRateLimitBuckets('203.0.113.9', null)[0].key).toBe('rl:mcp:203.0.113.9'); // IPv4 unchanged
});

it('POST /agent-halts keys its per-IP limit by /64', async () => {
  const cache = recordingCache();
  const app = appFrom(createAgentHaltsRouter({ db: noDb, cache }));
  expectSlash64(await keysFor(cache, () => request(app).post('/').send({})), 'rl:agent-halts:ip:');
});

it('the PR gate and its maintainer setup key their per-IP limits by /64', async () => {
  const prior = process.env.GITHUB_PR_GATE_ENABLED; process.env.GITHUB_PR_GATE_ENABLED = 'true';
  try {
    const gate = recordingCache(); const signIn = recordingCache(); const setup = recordingCache();
    const gateApp = appFrom(createGitHubPrGateRouter(noDb, asRedis(gate), {}));
    expectSlash64(await keysFor(gate, () => request(gateApp).get('/octo/thing/1')), 'pr-gate:');
    const signInApp = appFrom(createGitHubPrGateSetupRouter(noDb, signIn));
    expectSlash64(await keysFor(signIn, () => request(signInApp).post('/sign-in')), 'pr-gate-sign-in:ip:');
    const setupApp = appFrom(createGitHubPrGateSetupRouter(noDb, setup));
    expectSlash64(await keysFor(setup, () => request(setupApp).get('/repos/octo/thing')), 'pr-gate-setup:ip:');
  } finally { if (prior === undefined) delete process.env.GITHUB_PR_GATE_ENABLED; else process.env.GITHUB_PR_GATE_ENABLED = prior; }
});

it('POST /present/verify keys its per-IP limit by /64', async () => {
  const cache = recordingCache();
  const app = appFrom(createPresentRouter({ cache }));
  for (const ip of [...SAME_64, OTHER_64]) {
    expect((await request(app).post('/verify').set('X-Forwarded-For', ip).send({})).status).toBe(429);
  }
  expect(cache.keys).toEqual([
    'rl:present-verify:ip:2001:db8:1:2::/64',
    'rl:present-verify:ip:2001:db8:1:2::/64',
    'rl:present-verify:ip:2001:db8:1:3::/64',
  ]);
});

it('the earning-proposal reads key their per-IP limits by /64', async () => {
  const cache = recordingCache();
  const app = appFrom(createEarningProposalRouter({ cache, db: {} } as unknown as AgentBankDeps));
  await request(app).get('/earning-proposals').set('X-Forwarded-For', SAME_64[0]);
  await request(app).get('/earning-proposals/code_commit').set('X-Forwarded-For', SAME_64[1]);
  await request(app).get('/earning-proposals').set('X-Forwarded-For', OTHER_64);
  expect(cache.keys).toEqual([
    'rl:earning-browse:ip:2001:db8:1:2::/64',
    'rl:earning-get:ip:2001:db8:1:2::/64',
    'rl:earning-browse:ip:2001:db8:1:3::/64',
  ]);
});

it('server.ts keys the account-creation and recovery per-IP limits by /64', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
  const perIpKeys = [...source.matchAll(/`((?:rl:)?[a-z-]+:ip:)\$\{([^}]+)\}`/g)];
  expect(perIpKeys.map((m) => m[1]).sort()).toEqual(['recover:ip:', 'rl:users-create:ip:']); // the scan finds both sites
  for (const match of perIpKeys) expect(match[2]).toMatch(/^rateLimitIpKey\(/);
});

describe('the remaining per-IP limits key an IPv6 client by its /64', () => {
  it('wants browse', async () => {
    const cache = recordingCache();
    const app = appFrom(createWantsRouter({ cache, db: noDb } as unknown as AgentBankDeps));
    expectSlash64(await keysFor(cache, () => request(app).get('/')), 'rl:want-browse:ip:');
  });

  it('enterprise pilot requests', async () => {
    const cache = recordingCache();
    const app = appFrom(createEnterpriseRouter({ cache, db: noDb }));
    const body = { name: 'A', email: 'a@example.com', company: 'C', role: 'R' };
    expectSlash64(await keysFor(cache, () => request(app).post('/pilot').send(body)), 'enterprise:ip:');
  });

  it('launch-notify signups', async () => {
    const cache = recordingCache();
    const app = appFrom(createNotifyRouter({ cache, db: noDb }));
    expectSlash64(await keysFor(cache, () => request(app).post('/').send({ email: 'a@example.com' })), 'notify:ip:');
  });

  it('community subscriptions', async () => {
    const cache = recordingCache();
    const app = appFrom(createCommunityRouter({ cache: asRedis(cache), db: noDb }));
    expectSlash64(await keysFor(cache, () => request(app).post('/subscribe').send({ email: 'a@example.com' })), 'community-subscribe:ip:');
  });

  it('passkey backup challenges', async () => {
    const cache = recordingCache();
    const app = appFrom(createPasskeyBackupRouter({ cache: asRedis(cache), db: noDb, authenticate: (_req, _res, next) => next() }));
    expectSlash64(await keysFor(cache, () => request(app).post('/challenge').send({})), 'rl:passkey-backup:challenge:ip:');
  });

  it('wallet hand-off joins', async () => {
    const cache = recordingCache();
    const app = appFrom(createWalletHandoffRouter({ cache: asRedis(cache), db: noDb }));
    expectSlash64(await keysFor(cache, () => request(app).post('/join').send({})), 'rl:handoff:join:ip:');
  });
});

/**
 * Every `req.ip` read in the routes and server either goes straight into `rateLimitIpKey`, or
 * is one of the reads named here, each of which is keyed by /64 further down (or is not a limiter
 * key at all). A new full-address limiter key fails this scan.
 */
const RAW_IP_READS_KEYED_LATER: Readonly<Record<string, number>> = {
  'routes/enterprise.ts': 1, // `enterprise:ip:${rateLimitIpKey(ip)}`; the stored audit keeps the full address
  'routes/notify.ts': 1, // `notify:ip:${rateLimitIpKey(ip)}`
  'routes/mcp.ts': 1, // mcpRateLimitBuckets keys it by /64
  'server.ts': 4, // users-create and recover wrap it in rateLimitIpKey; the on-ramp and location reads are not limiter keys
};

function rawIpReads(source: string): number {
  let count = 0;
  for (const line of source.split('\n')) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue; // comments are not reads
    const reads = line.match(/\breq\.ip\b/g)?.length ?? 0;
    const keyed = line.match(/rateLimitIpKey\(req\.ip\b/g)?.length ?? 0;
    count += reads - keyed;
  }
  return count;
}

describe('no per-IP limiter keys a full IPv6 address', () => {
  const srcDir = path.join(__dirname, '..');
  const files = [
    'server.ts',
    ...fs.readdirSync(__dirname).filter((f) => f.endsWith('.ts') && !f.includes('.test.')).map((f) => `routes/${f}`),
  ];

  it('every raw req.ip read in the routes and server is a named one', () => {
    let keyedSites = 0;
    for (const file of files) {
      const source = fs.readFileSync(path.join(srcDir, file), 'utf8');
      keyedSites += source.match(/rateLimitIpKey\(req\.ip\b/g)?.length ?? 0;
      expect({ file, raw: rawIpReads(source) }).toEqual({ file, raw: RAW_IP_READS_KEYED_LATER[file] ?? 0 });
    }
    expect(keyedSites).toBeGreaterThan(20); // the scan reached the keyed sites, not an empty tree
  });

  it('RED control: a full-address limiter key is counted as a raw read', () => {
    expect(rawIpReads("const limited = await checkRateLimitStrict(`computer-pairing:start:${req.ip}`, 10, 60);")).toBe(1);
    expect(rawIpReads("const ip = rateLimitIpKey(req.ip || req.socket.remoteAddress || 'unknown');")).toBe(0);
    expect(rawIpReads('// req.ip resolves to the client hop')).toBe(0);
  });
});
