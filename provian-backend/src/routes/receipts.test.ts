/**
 * Work receipts through the public API: what it takes to publish one, that the file it serves passes
 * the published verifier, what a client's code does, and which approvals become an act of work.
 */
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { ethers } from 'ethers';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { nodeReceiptCrypto } from '../../../provian-agent-sdk/src/receipt';
import { createFakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { rememberOwnerEmail } from '../core/receipts/owner-emails';
import { deleteExpiredDrafts, deleteReceiptPage, deleteReceiptsWhere } from '../core/receipts/store';
import { nativeWalletAddressIndexId } from '../core/pvt/native-wallet-registration';
import { completeReceiptAnchors } from '../core/receipts/publish';
import { actLeafOf, batchLeafOf, merkleProofOf, merkleRootOf, type ActRecord } from '../core/meter/meter-wire';
import { anchoredLeafOf } from '../core/meter/pe-export-wire';
import {
  receiptActsDigestOf, receiptEmailCommitmentOf, receiptLinesRootOf, receiptSigningText, verifyReceiptEvidence,
  RECEIPT_SCHEMA, type Receipt, type ReceiptEvidence, type ReceiptLine, type ReceiptWitness,
} from '../core/meter/receipt-wire';
import { provenEmailHash } from '../core/agent-attribution/author-mappings';
import { createReceiptsRouter } from './receipts';

const mockSealed: Record<string, unknown>[] = [];
jest.mock('../core/agent-bank/pe-utils', () => ({
  generatePE: async (deps: { db: Firestore }, params: Record<string, unknown> & {
    atomicEntityPrecondition(t: Transaction): Promise<void>; atomicEntityWrite(t: Transaction, id: string): void;
  }) => {
    const peId = `pe_${mockSealed.length + 1}`;
    await deps.db.runTransaction(async (txn) => {
      await params.atomicEntityPrecondition(txn);
      params.atomicEntityWrite(txn, peId);
    });
    mockSealed.push(params);
    return { peId, peHash: 'aa'.repeat(32), prevHash: 'genesis' };
  },
}));

const owner = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const stranger = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const ISSUER = owner.address.toLowerCase();
const WALLET = 'wallet_aw_12345678-aaaa-bbbb-cccc-1234567890ab';
const ACTOR = 'agent_me';
const TOKEN = `0x${'ab'.repeat(20)}`;
const TX = `0x${'cd'.repeat(32)}`;
const BURN_ID = crypto.createHash('sha256').update(`base:${TX}`).digest('hex');
const FIVE = '5000000000000000000';
const T0 = 1_798_790_400_000;
const NOW = T0 + 1_000_000;
const pair = crypto.generateKeyPairSync('ed25519');
const JWK = pair.publicKey.export({ format: 'jwk' }) as { x: string };
const env = { ATTESTATION_SIGNING_KEY: JSON.stringify({ ...pair.privateKey.export({ format: 'jwk' }), kid: 'k1' }) } as unknown as NodeJS.ProcessEnv;
const REPO = 'acme/secret-client-repo';
const CLIENT = 'dana@client.example';

const act = (i: number, type: string, pricing: Record<string, unknown>): ActRecord => ({
  pe_id: `pe_act_${i}`, pe_hash: i.toString(16).padStart(64, '0'), prev_hash: 'genesis', timestamp: T0 + i * 1000, action_type: type, pricing,
});
const sealedPricing = { private_pricing: { schema: 'provian.private-pricing.v1', nonce: 'ab'.repeat(12), data: 'ff'.repeat(32) } };
const device = [1, 2, 3].map((i) => act(i, 'agent_tool_orchestration', sealedPricing));
const commit = act(7, 'service:github_commit', { metadata: { verified: true, commit_sha: 'c'.repeat(40), repo: REPO } });
const box = { alg: 'A256GCM' as const, iv: 'A'.repeat(16), ciphertext: 'B'.repeat(40) };

function batchFor(acts: readonly ActRecord[], deviceId: string, hash: string, actor = ACTOR, segment?: number) {
  const leaves = acts.map(actLeafOf);
  const identity = { device_id: deviceId, actor_id: actor, seq: 1, batch_hash: hash.repeat(32), acts_root: merkleRootOf(leaves) };
  const leaf = batchLeafOf(identity);
  return {
    identity, leaf,
    anchor: { day: '2026-12-31', ...(segment !== undefined ? { segment } : {}), anchor_batch_id: `0x${'00'.repeat(32)}`, leaf_index: 0, leaf_count: 1, leaf_hash: leaf, proof: [], merkle_root: `0x${anchoredLeafOf(leaf).replace(/^0x/, '')}`, anchor_tx_hash: null, anchored_at_ms: NOW },
    entries: (n: number, batch: number) => acts.map((a, i) => ({ n, batch, act: a, act_proof: merkleProofOf(leaves, i) })),
  };
}
const own = batchFor(device, 'dev_1', 'be');
// Anchored apart from the first, as a day's segment is.
const relayed = batchFor([commit], `relay:${ACTOR}`, 'ce', ACTOR, 1);

const workLine = (n: number, witness: ReceiptWitness, acts: readonly ActRecord[]): ReceiptLine => ({
  n, kind: 'work', witness, salt: n.toString(16).padStart(32, '0'), action_type: acts[0].action_type, count: acts.length,
  first_at_ms: acts[0].timestamp, last_at_ms: acts[acts.length - 1].timestamp, acts_digest: receiptActsDigestOf(acts.map((a) => a.pe_hash)),
} as ReceiptLine);
function receiptOf(over: Partial<Receipt> = {}, lines: ReceiptLine[] = [workLine(1, 'device', device), workLine(2, 'relay', [commit])]): Receipt {
  return {
    schema: RECEIPT_SCHEMA, receipt_id: `rcp_${'0f'.repeat(16)}`, issuer: { kind: 'agent', address: ISSUER }, issued_at_ms: NOW,
    scope: { kind: 'project', project_ref: `prj_${'9a'.repeat(16)}`, from_ms: T0, to_ms: NOW }, lines, hidden: [],
    lines_root: receiptLinesRootOf(lines, []), private: box, ...over,
  };
}

function setup() {
  mockSealed.length = 0;
  const fake = createFakeFirestore();
  const db = fake as unknown as Firestore;
  fake.store.set(`agent_wallets/${WALLET}`, { address: ISSUER, agent_id: ACTOR, status: 'active', linked_human_user_id: 'user_1' });
  fake.store.set('wallets/hw_1', { user_id: 'user_1', type: 'human' });
  const keep = (b: typeof own, anchored: boolean) => fake.store.set(`meter_batches_v1/${b.identity.batch_hash}`, {
    ...b.identity, batch_leaf: b.leaf, day: '2026-12-31', accepted_at_ms: NOW, anchored, ...(anchored ? { anchor: b.anchor } : {}),
  });
  keep(own, true);
  keep(relayed, true);
  const mail: { to: string; code: string }[] = [];
  const baseReads: string[] = [];
  let clock = NOW;
  const burn = { ok: true, finality: 'final' as 'final' | 'provisional', reason: '', recorded: null as string | null, then: (): void => undefined };
  const app = express();
  app.use(express.json({ limit: '300kb' }));
  app.use('/v1/receipts', createReceiptsRouter({
    db, env, now: () => clock, publicBaseUrl: 'https://api.test', peBuffer: {} as never, recordPEAccrual: (async () => undefined) as never,
    cache: { checkRateLimit: async () => ({ allowed: true }), checkRateLimitStrict: async () => ({ allowed: true }) },
    readAnchorRoot: async (id) => { baseReads.push(id); return null; },
    sendCode: async (to, code) => { mail.push({ to, code }); return true; },
    recordBurn: (async (_d: unknown, p: { walletId: string; amountAtomic: string }) => {
      if (!burn.ok) return { ok: false, status: 400, error: 'x', reason: burn.reason };
      fake.store.set(`pvt_burn_records/${BURN_ID}`, { status: 'recorded', verified: true, wallet_id: p.walletId, amount_atomic: burn.recorded ?? p.amountAtomic, token_address: TOKEN, finality: burn.finality });
      burn.then();
      return { ok: true, burnId: BURN_ID, verified: true };
    }) as never,
  }));
  const start = async (receipt = receiptOf(), signer = owner, over: object = {}) => request(app).post('/v1/receipts')
    .send({ receipt, burn_tx_hash: TX, signature: await signer.signMessage(receiptSigningText(receipt, TX)), ...over });
  const PART = { part: 0, batches: [own.identity, relayed.identity], acts: [...own.entries(1, 0), ...relayed.entries(2, 1)] };
  const publish = async (receipt = receiptOf(), part: object = PART) => {
    const id = receipt.receipt_id;
    const token = (await start(receipt)).body.upload_token as string;
    const auth = { authorization: `Bearer ${token}` };
    await request(app).post(`/v1/receipts/${id}/acts`).set(auth).send(part);
    const send = () => request(app).post(`/v1/receipts/${id}/publish`).set(auth).send({ parts: 1 });
    return { id, res: await send(), again: send };
  };
  const evidence = async (id: string): Promise<ReceiptEvidence> => (await request(app).get(`/v1/receipts/${id}/evidence`)).body as ReceiptEvidence;
  const answer = (id: string, over: object = {}) => request(app).post(`/v1/receipts/${id}/answers`)
    .send({ email: CLIENT, email_salt: '7'.repeat(32), answer: 'approved', sealed: box, ...over });
  const confirm = (id: string, answerId: string, code: string) => request(app).post(`/v1/receipts/${id}/answers/${answerId}/confirm`).send({ code });
  return { fake, db, app, burn, mail, baseReads, keep, start, publish, evidence, answer, confirm, PART, tick: (ms: number) => { clock += ms; } };
}
const check = (e: ReceiptEvidence) => verifyReceiptEvidence(e, { keys: { k1: JWK.x }, minimumBurnAtomic: FIVE }, nodeReceiptCrypto, null);
const consumed = (t: ReturnType<typeof setup>) => t.fake.store.get(`burn_consumptions/${BURN_ID}`);

describe('publishing a receipt', () => {
  it("publishes a person's receipt when their address is stored with capitals, indexed or not", async () => {
    const receipt = receiptOf({ issuer: { kind: 'person', address: ISSUER } });
    for (const indexed of [true, false]) {
      const t = setup();
      t.fake.store.set('wallets/hw_1', { user_id: ACTOR, type: 'human', address: owner.address });
      if (indexed) t.fake.store.set(`native_wallet_address_index_v1/${nativeWalletAddressIndexId(ISSUER)}`, { owner_type: 'human', wallet_id: 'hw_1' });
      expect((await t.publish(receipt)).res.body).toEqual({ receipt_id: receipt.receipt_id, status: 'confirmed' });
      t.fake.store.set('wallets/hw_1', { user_id: ACTOR, type: 'human', address: owner.address, released_at_ms: 1 });
      expect((await t.start(receiptOf({ issuer: { kind: 'person', address: ISSUER }, receipt_id: `rcp_${'aa'.repeat(16)}` }))).body).toEqual({ error: 'issuer_not_found' });
    }
  });

  it('RED: a batch no act names is never looked up, and the first anchor that is not on Base ends the work', async () => {
    const t = setup();
    const invented = Array.from({ length: 60 }, (_, i) => {
      const b = batchFor([act(100 + i, 'agent_tool_orchestration', sealedPricing)], 'dev_1', (i + 16).toString(16).padStart(2, '0'), ACTOR, i + 2);
      return { ...b.identity, anchor: { day: b.anchor.day, segment: b.anchor.segment, proof: b.anchor.proof, merkle_root: b.anchor.merkle_root } };
    });
    const idle = await t.publish(receiptOf(), { ...t.PART, batches: [...t.PART.batches, ...invented] });
    expect(idle.res.body).toMatchObject({ status: 'confirmed' });
    expect(t.baseReads).toHaveLength(0);
    const u = setup();
    const named = invented.map((_, i) => ({ ...own.entries(1, 0)[0], batch: i }));
    expect((await u.publish(receiptOf(), { part: 0, batches: invented, acts: named })).res.body).toEqual({ error: 'batch_not_on_base' });
    expect(u.baseReads.length).toBeGreaterThan(0);
    expect(u.baseReads.length).toBeLessThanOrEqual(8);
  });

  it('says before the burn whether an issuer would be accepted, and signs only the amount that was burned', async () => {
    const t = setup();
    const ask = (issuer: object, actor: string) => request(t.app).post('/v1/receipts/preflight').send({ issuer, actor_id: actor });
    expect((await ask({ kind: 'agent', address: ISSUER }, ACTOR)).body).toEqual({ ok: true, minimum_burn_atomic: FIVE });
    expect((await ask({ kind: 'agent', address: ISSUER }, 'agent_other')).body).toEqual({ error: 'act_of_another_account' });
    expect((await ask({ kind: 'person', address: ISSUER }, ACTOR)).body).toEqual({ error: 'issuer_not_found' });
    t.burn.recorded = FIVE;
    expect((await t.start(receiptOf(), owner, { burn_atomic: '5000000000000000000000' })).body).toEqual({ error: 'burn_amount_mismatch' });
  });

  it('a start that finds its burn spent by this same receipt answers with the published receipt', async () => {
    const t = setup();
    const { id } = await t.publish();
    const row = t.fake.store.get(`work_receipts_v1/${id}`);
    t.fake.store.delete(`work_receipts_v1/${id}`);
    t.burn.then = () => t.fake.store.set(`work_receipts_v1/${id}`, row as Record<string, unknown>);
    expect((await t.start()).body).toEqual({ receipt_id: id, status: 'confirmed', upload_token: null });
  });

  it('a publish that loses its burn leaves no pieces, and an expired draft goes with its parts', async () => {
    const t = setup();
    const receipt = receiptOf();
    const token = (await t.start(receipt)).body.upload_token as string;
    const auth = { authorization: `Bearer ${token}` };
    await request(t.app).post(`/v1/receipts/${receipt.receipt_id}/acts`).set(auth).send(t.PART);
    t.fake.store.set(`burn_consumptions/${BURN_ID}`, { product: 'presentation' });
    const lost = () => request(t.app).post(`/v1/receipts/${receipt.receipt_id}/publish`).set(auth).send({ parts: 1 });
    expect((await lost()).body).toEqual({ error: 'burn_already_used' });
    expect([...t.fake.store.keys()].filter((k) => k.startsWith('work_receipt_chunks'))).toEqual([]);
    expect(await deleteExpiredDrafts(t.db, NOW + 24 * 3_600_000 + 1)).toBe(0);
    t.tick(24 * 3_600_000 + 1);
    expect((await lost()).body).toEqual({ error: 'draft_expired' });
    expect(await deleteExpiredDrafts(t.db, NOW + 25 * 3_600_000)).toBe(1);
    expect([...t.fake.store.keys()].filter((k) => k.startsWith('work_receipt'))).toEqual([]);
  });

  it('serves a file the published verifier accepts, spends the burn once and keeps nothing readable', async () => {
    const t = setup();
    const { id, res, again } = await t.publish();
    expect(res.body).toEqual({ receipt_id: id, status: 'confirmed' });
    const e = await t.evidence(id);
    const report = await check(e);
    expect(report.checks.filter((c) => c.result === 'fail')).toEqual([]);
    expect(report.verdict).toBe('consistent');
    // The commit named its repository, so it is shown by its leaf alone, and the upload is gone.
    expect(e.acts.map((a) => (a.redacted ? 'redacted' : 'act'))).toEqual(['act', 'act', 'act', 'redacted']);
    expect(JSON.stringify(e)).not.toContain(REPO);
    expect(JSON.stringify([...t.fake.store.entries()].filter(([k]) => k.startsWith('work_receipt')))).not.toContain(REPO);
    expect(consumed(t)).toMatchObject({ product: 'work_receipt', wallet_id: WALLET, ref: id });
    // A repeat of either request, after a lost reply, gets the same answer.
    expect((await again()).body).toEqual({ receipt_id: id, status: 'confirmed' });
    expect((await t.start()).body).toEqual({ receipt_id: id, status: 'confirmed', upload_token: null });
    expect((await request(t.app).get(`/v1/receipts/${id}`)).body).toMatchObject({ status: 'confirmed', answers: [], evidence_url: `https://api.test/v1/receipts/${id}/evidence` });
  });

  it('is confirming until the day is anchored, then the file carries the proof', async () => {
    const t = setup();
    t.keep(own, false);
    const { id, res } = await t.publish();
    expect(res.body.status).toBe('confirming');
    expect((await t.evidence(id)).batches.map((b) => b.anchor === undefined)).toEqual([true, false]);
    expect(await completeReceiptAnchors(t.db)).toMatchObject({ checked: 1, confirmed: 0 });
    t.keep(own, true);
    expect(await completeReceiptAnchors(t.db)).toMatchObject({ checked: 1, confirmed: 1, failed: 0 });
    const e = await t.evidence(id);
    expect(e.batches.every((b) => b.anchor !== undefined)).toBe(true);
    expect((await check(e)).verdict).toBe('consistent');
    expect((await request(t.app).get(`/v1/receipts/${id}`)).body.status).toBe('confirmed');
  });

  it('RED: only the issuer, with their own wallet and a real burn, can start one', async () => {
    const t = setup();
    expect((await t.start(receiptOf(), stranger)).body).toEqual({ error: 'signature_not_by_issuer' });
    const foreign = receiptOf({ issuer: { kind: 'agent', address: stranger.address.toLowerCase() } });
    expect((await t.start(foreign, stranger)).body).toEqual({ error: 'issuer_not_found' });
    expect((await t.start(receiptOf({ issuer: { kind: 'person', address: ISSUER } }))).body).toEqual({ error: 'issuer_not_found' });
    expect((await t.start(receiptOf(), owner, { burn_atomic: '4999999999999999999' })).body).toEqual({ error: 'burn_below_minimum' });
    t.burn.ok = false;
    t.burn.reason = 'insufficient_confirmations';
    const early = await t.start();
    expect([early.status, early.body]).toEqual([503, { error: 'burn_not_mined_yet' }]);
    t.burn.reason = 'transfer_mismatch';
    expect((await t.start()).body).toEqual({ error: 'burn_not_verified' });
    expect((await request(t.app).get(`/v1/receipts/${receiptOf().receipt_id}`)).status).toBe(404);
  });

  it('RED: a check that fails costs nothing, and the same burn publishes the corrected receipt', async () => {
    const t = setup();
    // Another account's batch, an act that isn't in its batch, a batch nobody accepted, a missing part.
    const theirs = batchFor(device, 'dev_1', 'fe', 'agent_other');
    t.fake.store.set(`meter_batches_v1/${theirs.identity.batch_hash}`, { ...theirs.identity, batch_leaf: theirs.leaf, day: '2026-12-31', accepted_at_ms: NOW, anchored: false });
    const only = receiptOf({}, [workLine(1, 'device', device)]);
    const tries: [object, string][] = [
      [{ part: 0, batches: [theirs.identity], acts: theirs.entries(1, 0) }, 'act_of_another_account'],
      [{ part: 0, batches: [{ ...theirs.identity, actor_id: ACTOR }], acts: theirs.entries(1, 0) }, 'act_of_another_account'],
      [{ part: 0, batches: [own.identity], acts: own.entries(1, 0).map((a) => ({ ...a, act: { ...a.act, timestamp: a.act.timestamp + 1 } })) }, 'act_not_in_batch'],
      [{ part: 0, batches: [{ ...own.identity, seq: 2 }], acts: own.entries(1, 0) }, 'batch_mismatch'],
      [{ part: 0, batches: [{ ...own.identity, batch_hash: '12'.repeat(32) }], acts: own.entries(1, 0) }, 'batch_unknown'],
      [{ part: 0, batches: [own.identity], acts: own.entries(1, 0).slice(1) }, 'act_count_mismatch'],
      [{ part: 1, batches: [own.identity], acts: own.entries(1, 0) }, 'part_missing'],
    ];
    for (const [part, reason] of tries) {
      const { res, id } = await t.publish(only, part);
      expect(res.body).toEqual({ error: reason });
      expect(consumed(t)).toBeUndefined();
      expect((await request(t.app).get(`/v1/receipts/${id}`)).status).toBe(404);
      for (const k of [...t.fake.store.keys()].filter((x) => x.startsWith('work_receipt'))) t.fake.store.delete(k);
    }
    expect((await t.publish(only, { part: 0, batches: [own.identity], acts: own.entries(1, 0) })).res.body.status).toBe('confirmed');
  });

  it('RED: a line can claim only the witness the relay can stand behind', async () => {
    const t = setup();
    const chain = receiptOf({}, [workLine(1, 'device', device), workLine(2, 'chain', [commit])]);
    expect((await t.publish(chain)).res.body).toEqual({ error: 'act_witness_not_confirmed', acts: [commit.pe_hash] });
    const hardware = receiptOf({}, [workLine(1, 'hardware', device), workLine(2, 'relay', [commit])]);
    expect((await t.publish(hardware)).res.body).toEqual({ error: 'hardware_report_not_confirmed', acts: device.map((a) => a.pe_hash) });
    // The relay recorded it but checked it with no one: not `relay`.
    const said = act(8, 'service:note', { metadata: { verified: false } });
    const b = batchFor([said], `relay:${ACTOR}`, 'de');
    t.keep(b, true);
    const claimed = receiptOf({}, [workLine(1, 'relay', [said])]);
    const part = { part: 0, batches: [b.identity], acts: b.entries(1, 0) };
    expect((await t.publish(claimed, part)).res.body).toEqual({ error: 'act_witness_not_confirmed', acts: [said.pe_hash] });
    // While the relay still keeps its own row for the act, that row answers.
    t.fake.store.set(`meter_act_keys_v1/${said.pe_id}`, { pe_hash: said.pe_hash, row: { witness_class: 'relay_verified' } });
    expect((await t.publish(claimed, part)).res.body.status).toBe('confirmed');
  });

  it('RED: one burn publishes one receipt, a published receipt never changes and its id is taken', async () => {
    const t = setup();
    await t.publish();
    const second = receiptOf({ receipt_id: `rcp_${'1f'.repeat(16)}` });
    expect((await t.start(second)).body).toEqual({ error: 'burn_already_used' });
    expect((await t.start(receiptOf({ issued_at_ms: NOW + 1 }))).body).toEqual({ error: 'receipt_already_published' });
    t.fake.store.set('agent_wallets/wallet_other', { address: stranger.address.toLowerCase(), agent_id: 'x', status: 'active' });
    expect((await t.start(receiptOf({ issuer: { kind: 'agent', address: stranger.address.toLowerCase() } }), stranger)).body).toEqual({ error: 'receipt_id_taken' });
    // Two drafts on one burn: whichever publishes first has it.
    const u = setup();
    const a = (await u.start()).body.upload_token as string;
    const b = (await u.start(second)).body.upload_token as string;
    const go = async (id: string, token: string) => {
      const auth = { authorization: `Bearer ${token}` };
      await request(u.app).post(`/v1/receipts/${id}/acts`).set(auth).send(u.PART);
      return (await request(u.app).post(`/v1/receipts/${id}/publish`).set(auth).send({ parts: 1 })).body as object;
    };
    expect(await go(receiptOf().receipt_id, a)).toMatchObject({ status: 'confirmed' });
    expect(await go(second.receipt_id, b)).toEqual({ error: 'burn_already_used' });
    expect((await request(u.app).post(`/v1/receipts/${second.receipt_id}/publish`).set({ authorization: `Bearer ${a}` }).send({ parts: 1 })).body).toEqual({ error: 'upload_token_invalid' });
  });
});

describe("a client's answer", () => {
  it('needs only the code from their email, is signed for this receipt, and mints once to the worker', async () => {
    const t = setup();
    const { id } = await t.publish();
    const started = await t.answer(id);
    expect(started.body).toMatchObject({ code_sent: true });
    expect(t.mail).toHaveLength(1);
    // The same request again sends no second email.
    expect((await t.answer(id)).body).toMatchObject({ answer_id: started.body.answer_id, code_sent: false });
    expect(t.mail).toHaveLength(1);
    expect((await request(t.app).get(`/v1/receipts/${id}`)).body.answers).toEqual([]);
    const done = await t.confirm(id, started.body.answer_id as string, t.mail[0].code);
    expect(done.body).toMatchObject({ pe_id: 'pe_1', sealed: box });
    expect((await t.confirm(id, started.body.answer_id as string, t.mail[0].code)).body).toEqual(done.body);
    expect(mockSealed).toHaveLength(1);
    expect(mockSealed[0]).toMatchObject({
      actionType: 'client_approval', walletId: WALLET, agentId: ACTOR, ownerType: 'agent', witnessClass: 'relay_verified',
      durableViaOrdinaryIntake: true, observedCanonicalEventId: `receipt_approval:${id}`, artifactHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(JSON.stringify([...t.fake.store.values()])).not.toContain(CLIENT);
    const report = await check(await t.evidence(id));
    expect(report.checks.filter((c) => c.result === 'fail')).toEqual([]);
    expect(report.answers).toMatchObject([{ answer: 'approved', email_commitment: receiptEmailCommitmentOf(CLIENT, '7'.repeat(32)) }]);
    // A second client's approval is recorded and mints nothing more.
    const other = await t.answer(id, { email: 'sam@client.example' });
    expect((await t.confirm(id, other.body.answer_id as string, t.mail[1].code)).body).toMatchObject({ pe_id: null });
    expect(mockSealed).toHaveLength(1);
    expect((await check(await t.evidence(id))).answers).toHaveLength(2);
  });

  it('RED: a wrong, expired or guessed code answers nothing', async () => {
    const t = setup();
    const { id } = await t.publish();
    const { answer_id: a } = (await t.answer(id)).body as { answer_id: string };
    const wrong = t.mail[0].code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i += 1) expect((await t.confirm(id, a, wrong)).body).toEqual({ error: 'code_wrong' });
    expect((await t.confirm(id, a, t.mail[0].code)).body).toEqual({ error: 'too_many_attempts' });
    const later = (await t.answer(id, { email: 'sam@client.example' })).body as { answer_id: string };
    t.tick(15 * 60_000);
    expect((await t.confirm(id, later.answer_id, t.mail[1].code)).body).toEqual({ error: 'code_expired' });
    expect((await t.confirm(`rcp_${'33'.repeat(16)}`, a, wrong)).body).toEqual({ error: 'receipt_not_found' });
    expect((await request(t.app).get(`/v1/receipts/${id}`)).body.answers).toEqual([]);
    expect(mockSealed).toHaveLength(0);
  });

  it("RED: an address the relay knows as the owner's is recorded and mints nothing; the client's own still does", async () => {
    const known: [string, (s: ReturnType<typeof setup>['fake']['store'], db: Firestore) => unknown][] = [
      ["a code host verified it on the linked person's account", (s) => s.set('github_wallet_links_v1/g', { wallet_id: 'hw_1', verified_email_hashes: [provenEmailHash(CLIENT)] })],
      ["the agent's setup command went to it, long ago", (_s, db) => rememberOwnerEmail(db, WALLET, crypto.createHash('sha256').update(CLIENT).digest('hex'))],
      ["the linked person's setup command went to it", (_s, db) => rememberOwnerEmail(db, 'user_1', crypto.createHash('sha256').update(CLIENT).digest('hex'))],
      ['it accepted a link with the agent, typed with capitals', (s) => s.set('agent_invites/i', { email: 'Dana@Client.example', status: 'accepted', agent_wallet_id: WALLET })],
      ['the linked person accepted a link sent to it', (s) => s.set('agent_invites/i', { email: CLIENT, status: 'accepted', agent_wallet_id: 'wallet_aw_other', accepted_by_user_id: 'user_1' })],
    ];
    for (const [, seed] of known) {
      const t = setup();
      await seed(t.fake.store, t.db);
      const { id } = await t.publish();
      const mine = (await t.answer(id)).body as { answer_id: string };
      expect((await t.confirm(id, mine.answer_id, t.mail[0].code)).body).toMatchObject({ pe_id: null, statement: expect.any(String) });
      expect(mockSealed).toHaveLength(0);
      const client = (await t.answer(id, { email: 'sam@client.example' })).body as { answer_id: string };
      expect((await t.confirm(id, client.answer_id, t.mail[1].code)).body).toMatchObject({ pe_id: 'pe_1' });
    }
    expect(known).toHaveLength(5);
  });

  it('a question names visible lines, mints nothing, and an approval waits for a final burn', async () => {
    const t = setup();
    t.burn.finality = 'provisional';
    const { id } = await t.publish();
    expect((await t.answer(id, { answer: 'questioned', lines: [9] })).body).toEqual({ error: 'line_not_found' });
    expect((await t.answer(id, { lines: [1] })).body).toEqual({ error: 'lines_only_with_a_question' });
    expect((await t.answer(id, { answer: 'milestone_accepted' })).body).toEqual({ error: 'receipt_has_no_milestone' });
    expect((await t.answer(id, { email: 'not an email' })).body).toEqual({ error: 'email_invalid' });
    expect(t.mail).toHaveLength(0);
    const q = (await t.answer(id, { answer: 'questioned', lines: [2, 1] })).body as { answer_id: string };
    expect((await t.confirm(id, q.answer_id, t.mail[0].code)).body).toMatchObject({ pe_id: null });
    expect((await check(await t.evidence(id))).answers).toMatchObject([{ answer: 'questioned', lines: [1, 2] }]);
    const yes = (await t.answer(id)).body as { answer_id: string };
    const early = await t.confirm(id, yes.answer_id, t.mail[1].code);
    expect([early.status, early.body]).toEqual([503, { error: 'burn_not_final_yet' }]);
    t.fake.store.set(`pvt_burn_records/${BURN_ID}`, { ...t.fake.store.get(`pvt_burn_records/${BURN_ID}`), finality: 'final' });
    expect((await t.confirm(id, yes.answer_id, t.mail[1].code)).body).toMatchObject({ pe_id: 'pe_1' });
  });

  it("an approval is never crowded out of the file by other people's answers", async () => {
    const t = setup();
    const { id } = await t.publish();
    const yes = (await t.answer(id)).body as { answer_id: string };
    await t.confirm(id, yes.answer_id, t.mail[0].code);
    const mine = t.fake.store.get(`work_receipt_answers_v1/${yes.answer_id}`) as Record<string, unknown>;
    for (let i = 0; i < 205; i += 1) {
      t.fake.store.set(`work_receipt_answers_v1/x${i}`, { ...mine, answer_id: `x${i}`, answered_at_ms: NOW + 10 + i, statement: `s${i}` });
    }
    const { answers } = await t.evidence(id);
    expect(answers).toHaveLength(200);
    expect(answers[0].statement).toBe(mine.statement);
    expect(answers[199].statement).toBe('s204');
    expect((await t.answer(id, { sealed: { ...box, ciphertext: 'B'.repeat(8_001) } })).body).toEqual({ error: 'answer_too_long' });
  });

  it('account deletion takes one receipt at a time, and only while its job is current', async () => {
    const t = setup();
    await t.publish();
    await expect(deleteReceiptPage(t.db, WALLET, async () => { throw new Error('stale_job'); })).rejects.toThrow('stale_job');
    expect([...t.fake.store.keys()].some((k) => k.startsWith('work_receipts_v1/'))).toBe(true);
    expect(await deleteReceiptPage(t.db, WALLET, async () => undefined)).toBe(true);
    expect(await deleteReceiptPage(t.db, WALLET, async () => undefined)).toBe(false);
    expect([...t.fake.store.keys()].filter((k) => k.startsWith('work_receipt'))).toEqual([]);
  });

  it('deleting the owner removes the receipt and everything kept for it', async () => {
    const t = setup();
    const { id } = await t.publish();
    await t.answer(id);
    expect(await deleteReceiptsWhere(t.db, 'wallet_id', WALLET)).toBeGreaterThan(3);
    expect([...t.fake.store.keys()].filter((k) => k.startsWith('work_receipt'))).toEqual([]);
  });
});
