/**
 * An owner's halt: who may place one, what replays do, what the feed carries, and where it is refused.
 */
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { ethers } from 'ethers';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { createAgentHaltsRouter } from '../../routes/agent-halts';
import { isOpenApiPath } from '../../routes/middleware/open-api-cors';
import { isGateAudience } from '../presentation/gate-audience';
import { STANDING_FEED_EVENTS_COLLECTION } from '../standing-feed/events';
import { presenterHandle, STANDING_HANDLE_SECRET_ENV } from '../standing-feed/handles';
import { publishStandingFeed, STANDING_HALTS_TYP } from '../standing-feed/publisher';
import { FEED_HALTS_PATH, FEED_HEAD_PATH, type StandingFeedSink } from '../standing-feed/sink';
import {
  AGENT_OWNER_HALTS_COLLECTION, carryOwnerHaltAcrossRotation, endOwnerHaltWithLink, isHalted,
  ownerHaltSigningText, readOwnerHalt, type OwnerHaltAction,
} from './owner-halt';

const SECRET = 'ab'.repeat(32);
const AGENT = 'wallet_aw_12345678-aaaa-bbbb-cccc-1234567890ab';
const NOW = 1_800_000_000_000;
const owner = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const stranger = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const pair = crypto.generateKeyPairSync('ed25519');
const ENV = {
  ATTESTATION_SIGNING_KEY: JSON.stringify({ ...pair.privateKey.export({ format: 'jwk' }), kid: 'halt-test' }),
  [STANDING_HANDLE_SECRET_ENV]: SECRET,
};
const handle = (epoch: number): string => presenterHandle(Buffer.from(SECRET, 'hex'), AGENT, epoch);

function setup(limited = false) {
  const fake = createFakeFirestore();
  const db = fake as unknown as Firestore;
  fake.store.set(`agent_wallets/${AGENT}`, { rotation_count: 0, linked_human_address: owner.address.toLowerCase(), address: stranger.address.toLowerCase() });
  let clock = NOW;
  const app = express();
  app.use(express.json());
  app.use('/v1/agent-halts', createAgentHaltsRouter({ db, now: () => clock, cache: { checkRateLimit: async () => ({ allowed: !limited }) } }));
  const send = async (action: OwnerHaltAction, at = clock, signer = owner, over: object = {}) =>
    request(app).post('/v1/agent-halts').send({ agent_wallet_id: AGENT, action, signed_at_ms: at,
      signature: await signer.signMessage(ownerHaltSigningText({ action, agentWalletId: AGENT, signedAtMs: at })), ...over });
  const events = () => [...fake.store.entries()].filter(([k]) => k.startsWith(`${STANDING_FEED_EVENTS_COLLECTION}/`))
    .map(([, v]) => v).sort((a, b) => Number(a.at_ms) - Number(b.at_ms)).map((e) => [e.kind, e.handle]);
  return { fake, db, send, events, tick: (ms: number) => { clock += ms; } };
}

describe('an owner halts their agent', () => {
  const saved = process.env[STANDING_HANDLE_SECRET_ENV];
  beforeEach(() => { process.env[STANDING_HANDLE_SECRET_ENV] = SECRET; });
  afterAll(() => { if (saved === undefined) delete process.env[STANDING_HANDLE_SECRET_ENV]; else process.env[STANDING_HANDLE_SECRET_ENV] = saved; });

  it('the signature halts and lifts, and each change is on the feed once', async () => {
    const t = setup();
    const first = NOW;
    expect((await t.send('halt')).body).toEqual({ agent_wallet_id: AGENT, halted: true, changed: true });
    expect(await isHalted(t.db, AGENT)).toBe(true);
    // The same request again gets the same state and stages nothing.
    expect((await t.send('halt', first)).body).toEqual({ agent_wallet_id: AGENT, halted: true, changed: false });
    t.tick(1000);
    expect((await t.send('halt')).body).toMatchObject({ halted: true, changed: false });
    t.tick(1000);
    expect((await t.send('lift')).body).toEqual({ agent_wallet_id: AGENT, halted: false, changed: true });
    expect(await isHalted(t.db, AGENT)).toBe(false);
    expect(t.events()).toEqual([['owner_halted', handle(0)], ['owner_lifted', handle(0)]]);
    // RED: the first halt, captured and sent again, cannot undo the lift.
    expect((await t.send('halt', first))).toMatchObject({ status: 409, body: { error: 'signature_out_of_date' } });
    expect(await isHalted(t.db, AGENT)).toBe(false);
  });

  it('RED: nobody else can, the agent itself included', async () => {
    const t = setup();
    expect(await t.send('halt', NOW, stranger)).toMatchObject({ status: 403, body: { error: 'not_the_owner' } });
    // A signature for one action never works for the other, and a stale one never works.
    const lift = await owner.signMessage(ownerHaltSigningText({ action: 'lift', agentWalletId: AGENT, signedAtMs: NOW }));
    expect((await t.send('halt', NOW, owner, { signature: lift })).status).toBe(403);
    expect((await t.send('halt', NOW - 301_000)).body).toEqual({ error: 'signature_expired' });
    expect((await t.send('halt', NOW, owner, { agent_wallet_id: `${AGENT}x` })).body).toEqual({ error: 'not_the_owner' });
    // With the link gone there is no owner.
    t.fake.store.set(`agent_wallets/${AGENT}`, { rotation_count: 0, linked_human_address: null });
    expect((await t.send('halt')).status).toBe(403);
    expect(t.events()).toEqual([]);
  });

  it('refuses a malformed request, a busy address and a halt no gate could hear of', async () => {
    const t = setup();
    for (const over of [{ action: 'pause' }, { signed_at_ms: 'now' }, { signed_at_ms: 9e15 }, { signature: '0x12' }, { agent_wallet_id: 'x' }]) {
      expect((await t.send('halt', NOW, owner, over)).status).toBe(400);
    }
    expect((await setup(true).send('halt')).status).toBe(429);
    delete process.env[STANDING_HANDLE_SECRET_ENV];
    expect(await t.send('halt')).toMatchObject({ status: 503, body: { error: 'standing_feed_unavailable' } });
    expect(await isHalted(t.db, AGENT)).toBe(false);
  });

  it('a stored halt that cannot be read stops the caller; it never reads as not halted', async () => {
    const t = setup();
    t.fake.store.set(`${AGENT_OWNER_HALTS_COLLECTION}/${AGENT}`, { schema: 'agent-owner-halt/v2', halted: false });
    await expect(isHalted(t.db, AGENT)).rejects.toThrow('owner_halt_unreadable');
  });

  it('follows a key rotation to the new handle, and ends with the link', async () => {
    const t = setup();
    await t.send('halt');
    const change = async (f: (txn: Transaction, prior: Awaited<ReturnType<typeof readOwnerHalt>>) => void) =>
      t.db.runTransaction(async (txn) => f(txn, await readOwnerHalt(t.db, AGENT, txn)));
    await change((txn, prior) => carryOwnerHaltAcrossRotation(txn, t.db, prior, 1, NOW + 10));
    expect(await isHalted(t.db, AGENT)).toBe(true);
    await change((txn, prior) => endOwnerHaltWithLink(txn, t.db, prior, NOW + 20));
    expect(await isHalted(t.db, AGENT)).toBe(false);
    expect(t.events()).toEqual([['owner_halted', handle(0)], ['owner_halted', handle(1)], ['owner_lifted', handle(1)]]);
    // An agent that is not halted gains nothing from either.
    await change((txn, prior) => { carryOwnerHaltAcrossRotation(txn, t.db, prior, 2, NOW + 30); endOwnerHaltWithLink(txn, t.db, prior, NOW + 30); });
    expect(t.events()).toHaveLength(3);
  });

  it('the feed publishes the handles halted now, and a failed write publishes no head', async () => {
    const t = setup();
    const files = new Map<string, string>();
    let down = false;
    const sink: StandingFeedSink = { put: async (p, body) => { if (down && p === FEED_HALTS_PATH) throw new Error('sink down'); files.set(p, body); } };
    const publish = (at: number) => publishStandingFeed({ db: t.db, sink, env: ENV, nowMs: () => at });
    const read = () => {
      const [h, p, s] = files.get(FEED_HALTS_PATH)!.split('.');
      expect(crypto.verify(null, Buffer.from(`${h}.${p}`), pair.publicKey, Buffer.from(s, 'base64url'))).toBe(true);
      expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toMatchObject({ typ: STANDING_HALTS_TYP });
      return JSON.parse(Buffer.from(p, 'base64url').toString()) as { as_of_seq: number; handles: string[] };
    };
    await publish(NOW);
    expect(read()).toMatchObject({ iss: 'https://provian.ai', as_of_seq: 0, handles: [] });
    await t.send('halt');
    await publish(NOW + 1);
    expect(read()).toMatchObject({ as_of_seq: 1, handles: [handle(0)] });
    // An idle run keeps the list.
    await publish(NOW + 2);
    expect(read().handles).toEqual([handle(0)]);
    t.tick(1000);
    await t.send('lift');
    down = true;
    const head = files.get(FEED_HEAD_PATH);
    await expect(publish(NOW + 2000)).rejects.toThrow('sink down');
    expect(files.get(FEED_HEAD_PATH)).toBe(head);
    down = false;
    await publish(NOW + 3000);
    expect(read()).toMatchObject({ as_of_seq: 2, handles: [] });
  });
});

it('a halt covers gates, not the Commons or the agent asking about its own record', () => {
  expect(isGateAudience('shop.example', 'x'.repeat(16))).toBe(true);
  expect(isGateAudience('provian.ai', 'github-pr:1:2:3')).toBe(true);
  expect(isGateAudience('provian:commons', 'x'.repeat(16))).toBe(false);
  expect(isGateAudience('provian.ai', 'erc8004-validation:0xabc')).toBe(false);
  // The open-origin rule covers the whole segment and nothing beside it.
  expect([isOpenApiPath('/v1/agent-halts'), isOpenApiPath('/v1/agent-halts/x'), isOpenApiPath('/v1/agent-haltsx'), isOpenApiPath('/v1/agent')])
    .toEqual([true, true, false, false]);
});
