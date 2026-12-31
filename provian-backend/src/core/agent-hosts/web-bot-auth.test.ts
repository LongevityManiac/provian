/**
 * An agent's request-key directory: what the SDK signs is what the relay checks and serves, only on
 * the agent's own host, and Provian's statement beside it follows the agent's key and halt.
 */
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import type { Firestore } from 'firebase-admin/firestore';
import { signDirectory } from '../../../../provian-agent-sdk/src/web-bot-auth';
import { generateRequestKey } from '../../../../provian-agent-sdk/src/request-key';
import { createAgentHostPublishRouter, createAgentHostsRouter } from '../../routes/agent-hosts';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { presenterHandle, STANDING_HANDLE_SECRET_ENV } from '../standing-feed/handles';
import { AGENT_BINDING_TYP, defaultHostLabel, hostLabelOf } from './web-bot-auth';

const SECRET = 'ab'.repeat(32);
const ME = 'wallet_aw_12345678-aaaa-bbbb-cccc-1234567890ab';
const OTHER = 'wallet_aw_87654321-aaaa-bbbb-cccc-1234567890ab';
const HOST = 'aw-12345678-aaaa-bbbb-cccc-1234567890ab.provian.ai';
const NOW = 1_800_000_000;
const pair = crypto.generateKeyPairSync('ed25519');
const env = { ATTESTATION_SIGNING_KEY: JSON.stringify({ ...pair.privateKey.export({ format: 'jwk' }), kid: 'k' }), [STANDING_HANDLE_SECRET_ENV]: SECRET } as unknown as NodeJS.ProcessEnv;
const key = generateRequestKey();

function setup() {
  const fake = createFakeFirestore();
  for (const id of [ME, OTHER]) fake.store.set(`agent_wallets/${id}`, { id, status: 'active', rotation_count: 0 });
  fake.store.set('commons_name_claims/atlas', { wallet_id: ME });
  fake.store.set('commons_name_claims/rival', { wallet_id: OTHER });
  let clock = NOW;
  const deps = { db: fake as unknown as Firestore, env, now: () => clock * 1000 };
  const app = express();
  app.use(express.json());
  app.use('/v1/agent-hosts', createAgentHostsRouter(deps));
  app.use('/v1/agent/wallet', createAgentHostPublishRouter({ ...deps, authenticateAgent: (req, _res, next) => { req.agentWallet = { id: ME } as never; next(); } }));
  const publish = (host = HOST, over: Record<string, unknown> = {}, signer = key, opts: Parameters<typeof signDirectory>[2] = { created: clock }, signedHost = host) => {
    const s = signDirectory(signedHost, signer, opts);
    return request(app).post(`/v1/agent/wallet/${ME}/web-bot-auth`).send({ host, keys: [s.key], signatures: [{ params: s.params, signature: s.signature }], ...over });
  };
  const get = (file: string, host = HOST) => request(app).get(`/v1/agent-hosts/${host}/${file}`).buffer(true).parse((res, done) => {
    let text = ''; res.on('data', (c: Buffer) => { text += c.toString(); }); res.on('end', () => done(null, text));
  });
  return { fake, app, publish, get, tick: (s: number) => { clock += s; } };
}
const DIRECTORY = 'http-message-signatures-directory';

function statement(jwt: string): Record<string, unknown> {
  const [h, p, s] = jwt.split('.');
  expect(crypto.verify(null, Buffer.from(`${h}.${p}`), pair.publicKey, Buffer.from(s, 'base64url'))).toBe(true);
  expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toMatchObject({ typ: AGENT_BINDING_TYP });
  return JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
}

describe('an agent publishes its request key', () => {
  it('serves the directory the agent signed, in the shape Cloudflare checks, and says whose it is', async () => {
    const t = setup();
    expect((await t.publish()).body).toMatchObject({ host: HOST, directory_url: `https://${HOST}/.well-known/${DIRECTORY}`, keys: [key.thumbprint] });
    const res = await t.get(DIRECTORY);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/http-message-signatures-directory+json');
    expect(JSON.parse(res.body as string)).toEqual({ keys: [{ ...key.publicJwk, kid: key.thumbprint }] });
    // Verified the way a stranger does it: from the response alone.
    const params = /^sig1=(.*)$/.exec(res.headers['signature-input'])![1];
    const signature = /^sig1=:(.*):$/.exec(res.headers.signature)![1];
    expect(params).toMatch(/^\("@authority";req\);.*;tag="http-message-signatures-directory"$/);
    expect(crypto.verify(null, Buffer.from(`"@authority";req: ${HOST}\n"@signature-params": ${params}`), crypto.createPublicKey({ key: key.publicJwk as unknown as crypto.JsonWebKey, format: 'jwk' }), Buffer.from(signature, 'base64'))).toBe(true);
    const bound = await t.get('provian-agent');
    expect(bound.headers['content-type']).toBe('application/jwt');
    expect(statement(bound.body as string)).toEqual({
      iss: 'https://provian.ai', host: HOST, standing_handle: presenterHandle(Buffer.from(SECRET, 'hex'), ME, 0),
      status: 'active', keys: [key.thumbprint], iat: NOW, exp: NOW + 3600,
    });
    expect((await t.publish('atlas', {}, key, { created: NOW }, 'atlas.provian.ai')).body.host).toBe('atlas.provian.ai');
  });

  it('stops vouching for a claimed name the moment the claim is gone or belongs to someone else', async () => {
    const t = setup();
    await t.publish('atlas.provian.ai');
    expect((await t.get(DIRECTORY, 'atlas.provian.ai')).status).toBe(200);
    for (const claim of [undefined, { wallet_id: OTHER }]) {
      if (claim === undefined) t.fake.store.delete('commons_name_claims/atlas');
      else t.fake.store.set('commons_name_claims/atlas', claim);
      expect((await t.get(DIRECTORY, 'atlas.provian.ai')).status).toBe(404);
      expect((await t.get('provian-agent', 'atlas.provian.ai')).status).toBe(404);
    }
  });

  it("RED: never on another agent's host, a reserved one, or for a host it was not signed for", async () => {
    const t = setup();
    expect((await t.publish('rival.provian.ai')).body).toEqual({ error: 'host_not_yours' });
    expect((await t.publish('unclaimed.provian.ai')).body).toEqual({ error: 'host_not_yours' });
    expect((await t.publish(`${defaultHostLabel(OTHER)}.provian.ai`)).body).toEqual({ error: 'host_not_yours' });
    // A claimed name shaped like another agent's host does not open it.
    t.fake.store.set(`commons_name_claims/${defaultHostLabel(OTHER)}`, { wallet_id: ME });
    expect((await t.publish(`${defaultHostLabel(OTHER)}.provian.ai`)).body).toEqual({ error: 'host_not_yours' });
    for (const h of ['api', 'relay', 'mcp', 'email', 'app.provian.ai', 'a.b.provian.ai', 'provian.ai', 'evil.com', 'under_score', 'xn--abc']) expect(hostLabelOf(h)).toBeNull();
    expect((await t.publish(HOST, {}, key, { created: NOW }, 'atlas.provian.ai')).body).toEqual({ error: 'directory_signature_invalid' });
  });

  it('RED: refuses a private key, a wrong key id, a future, expired or overlong signature', async () => {
    const t = setup();
    const s = signDirectory(HOST, key, { created: NOW });
    expect((await t.publish(HOST, { keys: [{ ...s.key, d: 'x' }] })).body).toEqual({ error: 'private_key_refused' });
    expect((await t.publish(HOST, { keys: [generateRequestKey().publicJwk] })).body).toEqual({ error: 'directory_signature_malformed' });
    expect((await t.publish(HOST, { signatures: [] })).body).toEqual({ error: 'directory_malformed' });
    for (const opts of [{ created: NOW + 600 }, { created: NOW - 100, lifetimeSeconds: 50 }, { created: NOW, lifetimeSeconds: 91 * 86_400 }]) {
      expect((await t.publish(HOST, {}, key, opts)).body).toEqual({ error: 'directory_signature_window' });
    }
    expect((await t.get(DIRECTORY)).status).toBe(404);
  });

  it('stops being served when it expires, the wallet key rotates, the wallet closes or it is removed', async () => {
    const t = setup();
    const status = async () => [(await t.get(DIRECTORY)).status, (await t.get('provian-agent')).status];
    await t.publish();
    expect(await status()).toEqual([200, 200]);
    t.fake.store.set(`agent_wallets/${ME}`, { id: ME, status: 'active', rotation_count: 1 });
    expect(await status()).toEqual([404, 404]);
    await t.publish();
    expect(statement((await t.get('provian-agent')).body as string).standing_handle).toBe(presenterHandle(Buffer.from(SECRET, 'hex'), ME, 1));
    t.tick(59 * 86_400 + 86_000);
    expect(Number(/max-age=(\d+)/.exec((await t.get(DIRECTORY)).headers['cache-control'])![1])).toBe(300);
    expect(statement((await t.get('provian-agent')).body as string).exp).toBe(NOW + 60 * 86_400);
    t.tick(500);
    expect(await status()).toEqual([404, 404]);
    await t.publish();
    t.fake.store.set(`agent_wallets/${ME}`, { id: ME, status: 'closed', rotation_count: 1 });
    expect(await status()).toEqual([404, 404]);
    expect((await t.publish()).body).toEqual({ error: 'wallet_not_active' });
    t.fake.store.set(`agent_wallets/${ME}`, { id: ME, status: 'active', rotation_count: 1 });
    expect((await request(t.app).delete(`/v1/agent/wallet/${ME}/web-bot-auth/${HOST}`)).body).toEqual({ removed: true });
    expect(await status()).toEqual([404, 404]);
  });

  it('says halted while the owner halts the agent, and gives no answer when that cannot be read', async () => {
    const t = setup();
    await t.publish();
    t.fake.store.set(`agent_owner_halts_v1/${ME}`, { schema: 'agent-owner-halt/v1', wallet_id: ME, halted: true, generation: 1, signed_at_ms: 1, event_at_ms: 1, epoch: 0 });
    expect(statement((await t.get('provian-agent')).body as string).status).toBe('halted');
    t.fake.store.set(`agent_owner_halts_v1/${ME}`, { schema: 'x' });
    expect((await t.get('provian-agent')).status).toBe(503);
  });
});
