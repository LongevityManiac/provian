/**
 * The published SDK against the relay's own receipt routes: a receipt drafted from a device's PEs,
 * burned for once, published, downloaded and checked by the published verifier. The burn is the only
 * step that costs money, so publishing is stopped after every single call it makes and run again.
 */
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { ethers } from 'ethers';
import type { Firestore } from 'firebase-admin/firestore';
import { runActVerbCli, type ActDeps } from '../../../provian-agent-sdk/src/act-verbs';
import { buildPeV2 } from '../../../provian-agent-sdk/src/meter/pe-builder';
import { actInclusionProofFor } from '../../../provian-agent-sdk/src/meter/prove';
import { MemoryPeStore, type StoredPeV2 } from '../../../provian-agent-sdk/src/meter/pe-store';
import { draftReceipt, hideLines, listReceipts, loadReceipt, openReceiptText, receiptPreview, saveReceipt, sealReceiptText, type DraftReceiptOptions } from '../../../provian-agent-sdk/src/receipt-build';
import { downloadEvidence, getReceipt, publishReceipt, type PublishReceiptOptions, type ReceiptWallet } from '../../../provian-agent-sdk/src/receipt-publish';
import type { ReceiptRecorder } from '../../../provian-agent-sdk/src/receipt-recorder';
import { createFakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { actLeafOf, actRecordOf, batchLeafOf, merkleRootOf, METER_GENESIS_PREV_HASH, peHashOf, PE_V2_SCHEMA, type PeV2 } from '../core/meter/meter-wire';
import { anchoredLeafOf } from '../core/meter/pe-export-wire';
import { receiptAnswerAad, receiptEmailCommitmentOf } from '../core/meter/receipt-wire';
import { createReceiptsRouter } from './receipts';

const owner = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const ADDRESS = owner.address.toLowerCase();
const WALLET = 'wallet_aw_12345678-aaaa-bbbb-cccc-1234567890ab';
const ACTOR = 'agent_me';
const DEVICE = `dev_${'a1'.repeat(32)}`;
const TOKEN = `0x${'ab'.repeat(20)}`;
const FIVE = 5n * 10n ** 18n;
const T0 = Date.parse('2026-10-01T08:00:00Z');
const NOW = T0 + 3_600_000;
const pair = crypto.generateKeyPairSync('ed25519');
const JWK = pair.publicKey.export({ format: 'jwk' }) as { x: string };
const env = { ATTESTATION_SIGNING_KEY: JSON.stringify({ ...pair.privateKey.export({ format: 'jwk' }), kid: 'k1' }) } as unknown as NodeJS.ProcessEnv;
const PINS = { keys: { k1: JWK.x }, minimumBurnAtomic: FIVE.toString() };
const SECRETS = { project: 'Zephyr Rebuild', client: 'Northwind Traders', title: 'December invoice', note: 'Agreed with Dana by phone', hiddenNote: 'Dana still owes for November' };
const REPO = 'acme/secret-client-repo';

const NO_PROJECTS: ReceiptRecorder = { recorderProjects: () => [], recorderProjectActs: () => [], recorderMeasures: () => { throw new Error('not asked for'); } };

const temps: string[] = [];
const servers: { close(): void }[] = [];
afterAll(() => {
  temps.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
  servers.forEach((s) => s.close());
});

/** One accepted batch on the relay, anchored or not. */
function keepBatch(fake: ReturnType<typeof createFakeFirestore>, identity: { device_id: string; actor_id: string; seq: number; batch_hash: string; acts_root: string }, leaves: string[], anchored: boolean): void {
  const leaf = batchLeafOf(identity);
  fake.store.set(`meter_batches_v1/${identity.batch_hash}`, {
    ...identity, batch_leaf: leaf, day: '2026-10-01', accepted_at_ms: NOW, anchored, act_leaves: leaves, act_count: leaves.length,
    ...(anchored ? { anchor: { day: '2026-10-01', segment: identity.seq, anchor_batch_id: `0x${'00'.repeat(32)}`, leaf_index: 0, leaf_count: 1, leaf_hash: leaf, proof: [], merkle_root: `0x${anchoredLeafOf(leaf).replace(/^0x/, '')}`, anchor_tx_hash: null, anchored_at_ms: NOW } } : {}),
  });
}

async function setup() {
  const fake = createFakeFirestore();
  const db = fake as unknown as Firestore;
  fake.store.set(`agent_wallets/${WALLET}`, { address: ADDRESS, agent_id: ACTOR, status: 'active' });

  // The device: seven acts in two batches, one more not sent yet, two sealed by the relay.
  const store = new MemoryPeStore(DEVICE);
  const pes: StoredPeV2[] = [];
  let prev = METER_GENESIS_PREV_HASH;
  for (let i = 0; i < 8; i += 1) {
    const pe = await buildPeV2({
      content: {
        action_type: i === 6 ? 'agent_commit' : 'agent_tool_orchestration', description: `${SECRETS.project} step ${i}`,
        metadata: { model_usage: { models: ['claude-opus-5-6'], input_tokens: 100, output_tokens: 10 } }, compute: null, geo: null, execution_env: null, parent_goal_pe_id: null,
      },
      deviceId: DEVICE, prevHash: prev, timestampMs: T0 + i * 60_000, peId: `pe_own_${i}`, privacySecret: 'device-secret',
    });
    await store.append(pe);
    pes.push(pe);
    prev = pe.pe_hash;
  }
  const send = async (seq: number, from: number, count: number, anchored: boolean): Promise<void> => {
    const leaves = pes.slice(from, from + count).map((pe) => actLeafOf(actRecordOf(pe)));
    const identity = { device_id: DEVICE, actor_id: ACTOR, seq, batch_hash: String(seq).repeat(64), acts_root: merkleRootOf(leaves) };
    await store.recordBatch({
      seq, batch_hash: identity.batch_hash, prev_batch_hash: METER_GENESIS_PREV_HASH, acts_root: identity.acts_root, first_index: from, count,
      last_pe_hash: pes[from + count - 1].pe_hash, created_at_ms: NOW, accepted_at_ms: NOW, actor_id: ACTOR, totals: null,
    }, null);
    keepBatch(fake, identity, leaves, anchored);
  };
  await send(1, 0, 5, true);
  await send(2, 5, 2, false);
  const seal = async (n: number, type: string, metadata: Record<string, unknown>, actor = ACTOR): Promise<PeV2> => {
    const pe: PeV2 = { schema: PE_V2_SCHEMA, pe_id: `pe_relay_${n}`, device_id: `relay:${actor}`, prev_hash: 'genesis', timestamp: T0 + n * 90_000, action_type: type, metadata };
    const leaves = [actLeafOf(actRecordOf(pe))];
    const identity = { device_id: `relay:${actor}`, actor_id: actor, seq: 10 + n, batch_hash: (n + 10).toString(16).padStart(2, '0').repeat(32), acts_root: merkleRootOf(leaves) };
    keepBatch(fake, identity, leaves, true);
    await store.recordReceived({
      mailbox_id: `m${n}`, pe_id: pe.pe_id, pe, pe_hash: peHashOf(pe), hash_checked: true, from_device: identity.device_id, from_actor: actor,
      batch_hash: identity.batch_hash, created_at_ms: NOW, received_at_ms: NOW,
    });
    return pe;
  };
  await seal(1, 'service:github_commit', { verified: true, commit_sha: 'c'.repeat(40), repo: REPO });
  await seal(2, 'agent_token_transfer', { verified: true, tx_hash: `0x${'de'.repeat(32)}` });

  const burns = new Map<string, { hash: string; amount: string }>();
  const codes: string[] = [];
  const app = express();
  app.use(express.json({ limit: '200kb' }));
  app.get('/v1/present/floor', (_req, res) => { res.json({ floors: { pe_fact: { floor_atomic: FIVE.toString() } } }); });
  app.use('/v1/receipts', createReceiptsRouter({
    db, env, now: () => NOW, publicBaseUrl: 'https://api.test', peBuffer: {} as never, recordPEAccrual: (async () => undefined) as never,
    cache: { checkRateLimit: async () => ({ allowed: true }), checkRateLimitStrict: async () => ({ allowed: true }) },
    readAnchorRoot: async () => null, sendCode: async (_to: string, code: string) => { codes.push(code); return true; },
    recordBurn: (async (_d: unknown, p: { walletId: string; amountAtomic: string; txHash: string }) => {
      const burnId = crypto.createHash('sha256').update(`base:${p.txHash}`).digest('hex');
      if (![...burns.values()].some((b) => b.hash === p.txHash)) return { ok: false, status: 400, error: 'x', reason: 'tx_not_found' };
      fake.store.set(`pvt_burn_records/${burnId}`, { status: 'recorded', verified: true, wallet_id: p.walletId, amount_atomic: p.amountAtomic, token_address: TOKEN, finality: 'final' });
      return { ok: true, burnId, verified: true };
    }) as never,
  }));
  const server = app.listen(0);
  servers.push(server);
  const { port } = server.address() as AddressInfo;

  const sent: string[] = [];
  /** Stops the run at one exact call: `before` it happens, or after it happened and its answer was lost. */
  let stopAt = Infinity;
  let calls = 0;
  const step = async <T>(run: () => Promise<T>): Promise<T> => {
    calls += 1;
    if (calls === stopAt) throw new Error('stopped');
    const out = await run();
    calls += 1;
    if (calls === stopAt) throw new Error('stopped');
    if (calls > stopAt) throw new Error('stopped');
    return out;
  };
  const fetchFn = (async (url: string, init?: RequestInit) => step(async () => {
    sent.push(`${url}\n${String(init?.body ?? '')}`);
    const response = await fetch(String(url).replace('https://relay.test', `http://127.0.0.1:${port}`), init);
    return new Response(await response.text(), { status: response.status, headers: { 'content-type': 'application/json' } });
  })) as unknown as typeof fetch;

  /** Named burns, as the signer's journal keeps them: signed once per name, then sent again. */
  let signatures = 0;
  const wallet = (named = true): ReceiptWallet => ({
    address: owner.address,
    sign: (text) => step(() => owner.signMessage(text)),
    wasSigned: async (name) => burns.has(name),
    mined: () => step(async () => 'success' as const),
    funds: () => step(async () => ({ pvt: burns.size === 0 ? FIVE : 0n, eth: 10n ** 15n, gas: 10n ** 12n })),
    burn: ({ name, amountAtomic, beforeSend }) => step(async () => {
      const held = burns.get(name);
      if (named && held !== undefined) return { txHash: held.hash, amountAtomic: held.amount };
      signatures += 1;
      const hash = `0x${crypto.createHash('sha256').update(`${name}${signatures}`).digest('hex')}`;
      await step(() => beforeSend(hash));
      burns.set(name, { hash, amount: amountAtomic.toString() });
      return { txHash: hash, amountAtomic: amountAtomic.toString() };
    }),
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-'));
  temps.push(dir);
  const getBatchProofs = async (hashes: readonly string[]) => ({
    status: 200, error: null, body: {
      batches: hashes.flatMap((h) => {
        const b = fake.store.get(`meter_batches_v1/${h}`) as Record<string, unknown> | undefined;
        if (b === undefined) return [];
        const anchor = b.anchor as { day: string; segment: number } | undefined;
        return [{ ...b, anchor: anchor === undefined ? null : { ...anchor, anchor_batch_id: meterId(anchor) } }];
      }),
      missing: hashes.filter((h) => !fake.store.has(`meter_batches_v1/${h}`)),
    },
  });
  const draft = (over: Partial<DraftReceiptOptions> = {}) => draftReceipt({
    issuer: { kind: 'agent', address: ADDRESS }, source: { stores: [store], batchProofs: { getBatchProofs } }, dir, now: NOW, recorder: NO_PROJECTS, fromMs: T0, ...over,
  });
  const publish = (id: string, w = wallet(), over: Partial<PublishReceiptOptions> = {}) => publishReceipt(id, { wallet: w, batchProofs: { getBatchProofs }, relayUrl: 'https://relay.test', fetchFn, dir, sleep: async () => undefined, now: () => NOW, ...over });
  const read = { relayUrl: 'https://relay.test', fetchFn, dir };
  return {
    fake, store, seal, dir, codes, sent, burns, wallet, fetchFn, draft, publish, read, getBatchProofs,
    signatures: () => signatures, calls: () => calls, stop: (n: number) => { stopAt = n; calls = 0; },
  };
}
const meterId = (a: { day: string; segment: number }): string => jest.requireActual<typeof import('../core/meter/pe-export-wire')>('../core/meter/pe-export-wire').meterAnchorBatchIdOf(a.day, a.segment);
type Rig = Awaited<ReturnType<typeof setup>>;
const published = (r: Rig) => [...r.fake.store.entries()].filter(([k, v]) => k.startsWith('work_receipts_v1/') && (v as { status: string }).status !== 'draft');

describe('drafting from this machine', () => {
  it('groups acts by who saw them, says it in plain words and names what is left out', async () => {
    const r = await setup();
    await r.seal(3, 'service:note', { verified: false });
    await r.seal(4, 'agent_tool_orchestration', { verified: true }, 'agent_other');
    const preview = receiptPreview(await r.draft({ notes: [SECRETS.note], title: SECRETS.title }));
    expect(preview.lines.map((l) => l.words)).toEqual([
      '6 acts of agent tool orchestration, 2026-10-01 08:00 UTC to 2026-10-01 08:05 UTC (seen by the recording machine)',
      '1 act of service github commit, 2026-10-01 08:01 UTC (checked by Provian with someone else)',
      '1 act of agent token transfer, 2026-10-01 08:03 UTC (read from a public blockchain)',
      '1 act of agent commit, 2026-10-01 08:06 UTC (seen by the recording machine)',
      `Note: ${SECRETS.note} (the owner's own words)`,
    ]);
    expect(preview.lines[0].line).toMatchObject({ detail: { models: ['claude-opus-5-6'], measures: { input_tokens: 600, output_tokens: 60 } } });
    expect(preview.left_out.map((l) => [l.reason, l.count])).toEqual([['not_sent_yet', 1], ['other_account', 1], ['not_checked_by_relay', 1]]);
    expect(preview).toMatchObject({ hidden_count: 0, acts: 9, acts_not_anchored_yet: 2, private_text: { title: SECRETS.title, notes: { 5: SECRETS.note } } });
    expect(new Set(preview.lines.map((l) => l.salt)).size).toBe(5);
  });

  it('narrows by id, by project and by time, and refuses a draft of everything or nothing', async () => {
    const r = await setup();
    const one = receiptPreview(await r.draft({ fromMs: undefined, peIds: ['pe_own_2', 'pe_elsewhere'] }));
    expect(one).toMatchObject({ acts: 1, left_out: [{ reason: 'not_found', pe_ids: ['pe_elsewhere'] }] });
    const recorder: ReceiptRecorder = {
      recorderProjects: () => [{ project_ref: `prj_${'9a'.repeat(16)}`, name: SECRETS.project, paths: ['/work/zephyr'] }],
      recorderProjectActs: () => ['pe_own_0', 'pe_own_1'],
      recorderMeasures: () => ({ measures: { active_ms: 5_400_000, commits: 3, sessions: 0, directed_share_bps: 9_000 }, tools: ['claude-code'], models: [], person_unknown: ['cursor'], from_ms: T0, to_ms: T0 + 60_000 }),
    };
    const state = await r.draft({ recorder, project: '/work/zephyr' });
    const project = receiptPreview(state);
    expect(project.lines.map((l) => l.words)[1]).toBe("1 h 30 min active, 3 commits, 2026-10-01 08:00 UTC to 2026-10-01 08:01 UTC (kept by the owner's own recorder; signed by the owner, not proven)");
    expect(project).toMatchObject({ acts: 2, scope: { kind: 'project' }, private_text: { project: SECRETS.project } });
    expect(JSON.stringify(state.receipt)).not.toContain(SECRETS.project);
    await expect(r.draft({ project: SECRETS.project })).rejects.toMatchObject({ code: 'RECORDER_NOT_SET_UP' });
    await expect(r.draft({ fromMs: undefined })).rejects.toMatchObject({ code: 'NOTHING_SELECTED' });
    await expect(r.draft({ fromMs: undefined, toMs: T0 - 1 })).rejects.toMatchObject({ code: 'NOTHING_TO_SHOW' });
  });

  it('takes acts back from the PE Archive once their day left this machine, and names them when it cannot', async () => {
    const r = await setup();
    const held = await r.store.readPes(0, 5);
    const entries = await Promise.all(held.map(async (s) => {
      const built = await actInclusionProofFor(r.store, s.pe.pe_id);
      if (!built.ok) throw new Error(built.reason);
      return { index: s.index, pe: s.pe, inclusion: built.proof };
    }));
    await r.store.dropArchivedDay({ day: '2026-10-01', wallet: WALLET, part_sha256s: [], pes: held.map((s) => ({ index: s.index, pe_id: s.pe.pe_id, pe_hash: s.pe.pe_hash })) });
    const pullDay = async () => ({ ok: true as const, payloads: [{ schema: 'x', wallet: WALLET, day: '2026-10-01', device_id: DEVICE, part: 0, entries }] });
    const source = { stores: [r.store], batchProofs: { getBatchProofs: r.getBatchProofs } };
    const state = await r.draft({ source: { ...source, archive: { pullDay } } });
    expect(receiptPreview(state)).toMatchObject({ acts: 9 });
    expect((await r.publish(state.receipt_id)).status).toBe('confirming');
    expect(receiptPreview(await r.draft({ source }))).toMatchObject({ acts: 4, left_out: expect.arrayContaining([expect.objectContaining({ reason: 'archive_unavailable', count: 5 })]) });
  });

  it('RED: a batch the relay dropped before its proof was kept is left out, not published on trust', async () => {
    const r = await setup();
    r.fake.store.delete(`meter_batches_v1/${'2'.repeat(64)}`);
    expect(receiptPreview(await r.draft())).toMatchObject({ left_out: expect.arrayContaining([expect.objectContaining({ reason: 'batch_no_longer_held', count: 2 })]) });
  });
});

describe('publishing', () => {
  it('publishes with one burn, and the evidence passes the published verifier', async () => {
    const r = await setup();
    const { receipt_id: id } = await r.draft({ title: SECRETS.title, client: SECRETS.client, notes: [SECRETS.note] });
    const out = await r.publish(id);
    expect(out).toMatchObject({ receipt_id: id, status: 'confirming', changed: [], hidden_count: 0 });
    expect(out.link).toMatch(new RegExp(`^https://provian\\.ai/receipt\\?id=${id}#k=[A-Za-z0-9_-]{43}$`));
    const file = path.join(r.dir, 'evidence.json');
    const report = await downloadEvidence(id, file, { ...r.read, offline: true, pins: PINS });
    expect(report.checks.filter((c) => c.result === 'fail')).toEqual([]);
    expect(report).toMatchObject({ verdict: 'consistent', file });
    expect(fs.readFileSync(file, 'utf8')).not.toContain(REPO);
    expect((await getReceipt(out.link, { ...r.read, dir: '/nowhere' })).private_text).toEqual({ title: SECRETS.title, client: SECRETS.client, notes: { 5: SECRETS.note } });
    expect((await getReceipt(id, { ...r.read, dir: '/nowhere' })).private_text).toBeNull();
    // An RPC that gives no answer keeps the file and is no verdict.
    const unread = path.join(r.dir, 'unread.json');
    await expect(downloadEvidence(id, unread, { ...r.read, rpcUrl: 'http://127.0.0.1:9', pins: PINS })).rejects.toMatchObject({ code: 'CHECK_NOT_RUN' });
    expect(fs.existsSync(unread)).toBe(true);
    // Again, after a lost answer: the same receipt, and nothing is signed.
    expect(await r.publish(id)).toMatchObject({ receipt_id: id, link: out.link });
    expect(r.signatures()).toBe(1);
  });

  it('names, notes and the link key never reach the relay', async () => {
    const r = await setup();
    const state = await r.draft({ title: SECRETS.title, client: SECRETS.client, milestone: SECRETS.project, notes: [SECRETS.note, SECRETS.hiddenNote], hide: [6] });
    await r.publish(state.receipt_id);
    const wire = r.sent.join('\n');
    for (const secret of [...Object.values(SECRETS), state.link_key]) {
      expect(wire).not.toContain(secret);
      expect(JSON.stringify([...r.fake.store.entries()])).not.toContain(secret);
    }
    // The control: what the search would find if a name were sent.
    expect(`${wire}${SECRETS.client}`).toContain(SECRETS.client);
  });

  it("a hidden line leaves only its commitment, and a hidden note's words are not in the ciphertext", async () => {
    const r = await setup();
    const shown = await r.draft({ notes: [SECRETS.note, SECRETS.hiddenNote] });
    const open = (s: typeof shown) => JSON.stringify(openReceiptText(s.link_key, s.receipt_id, s.receipt.private));
    expect(open(shown)).toContain(SECRETS.hiddenNote);
    const hidden = hideLines(shown, [1, 6]);
    expect(open(hidden)).toContain(SECRETS.note);
    expect(open(hidden)).not.toContain(SECRETS.hiddenNote);
    expect(hidden.receipt.private.iv).not.toBe(shown.receipt.private.iv);
    expect(hidden.receipt.hidden.map((h) => h.n)).toEqual([1, 6]);
    expect(hidden.receipt.lines_root).toBe(shown.receipt.lines_root);
    saveReceipt(hidden, r.dir);
    await r.publish(hidden.receipt_id);
    // The hidden line's acts are not uploaded either.
    expect(r.sent.join('\n')).not.toContain('pe_own_0');
    const report = await downloadEvidence(hidden.receipt_id, path.join(r.dir, 'e.json'), { ...r.read, offline: true, pins: PINS });
    expect(report).toMatchObject({ verdict: 'consistent', hidden_count: 2 });
    expect(() => hideLines(shown, [9])).toThrow(/no line 9/);
  });

  it('stopped after any call and run again, it burns once and publishes one receipt', async () => {
    const clean = await setup();
    await clean.publish((await clean.draft()).receipt_id);
    const total = clean.calls();
    expect(total).toBeGreaterThan(15);
    let resumedWithBurn = 0;
    for (let at = 1; at <= total; at += 1) {
      const r = await setup();
      const { receipt_id: id } = await r.draft();
      r.stop(at);
      await r.publish(id).catch(() => undefined);
      if (r.burns.size === 1 && published(r).length === 0) resumedWithBurn += 1;
      r.stop(Infinity);
      const out = await r.publish(id);
      expect([at, r.burns.size, published(r).length]).toEqual([at, 1, 1]);
      expect(loadReceipt(id, r.dir)?.burn?.tx_hash).toBe([...r.burns.values()][0].hash);
      expect(out.burn_tx).toBe([...r.burns.values()][0].hash);
    }
    // The sweep really did stop between the burn and the end.
    expect(resumedWithBurn).toBeGreaterThan(3);
  }, 60_000);

  it('RED control: a wallet that forgets what it signed burns twice, and the count above would show it', async () => {
    const r = await setup();
    const { receipt_id: id } = await r.draft();
    const forgetful = { ...r.wallet(false), wasSigned: async () => false };
    r.stop(12);
    await r.publish(id, forgetful).catch(() => undefined);
    expect(r.signatures()).toBe(1);
    r.stop(Infinity);
    await r.publish(id, forgetful);
    expect(r.signatures()).toBe(2);
  });

  it('corrects the lines the relay refuses, signs again for the same burn and says what changed', async () => {
    const r = await setup();
    // Neither says whether the relay checked it; only the relay's own row can.
    await r.seal(5, 'client_approval', { receipt_id: 'x' });
    const said = await r.seal(6, 'commons_note', {});
    r.fake.store.set('meter_act_keys_v1/pe_relay_5', { pe_hash: peHashOf((await r.store.listReceived()).find((x) => x.pe_id === 'pe_relay_5')!.pe), row: { witness_class: 'relay_verified' } });
    const { receipt_id: id } = await r.draft({ notes: [SECRETS.note] });
    const out = await r.publish(id);
    expect(out.changed).toEqual(['1 act left out: Provian recorded it without checking with anyone else']);
    expect(out.left_out).toContainEqual(expect.objectContaining({ reason: 'relay_did_not_confirm', pe_ids: [said.pe_id] }));
    expect(r.signatures()).toBe(1);
    const view = await getReceipt(out.link, r.read);
    expect(view.receipt.lines.map((l) => (l.kind === 'work' ? l.action_type : l.kind))).toEqual(['agent_tool_orchestration', 'service:github_commit', 'agent_token_transfer', 'agent_commit', 'client_approval', 'note']);
    expect(view.private_text).toEqual({ notes: { 6: SECRETS.note } });
    expect((await downloadEvidence(id, path.join(r.dir, 'e.json'), { ...r.read, offline: true, pins: PINS })).verdict).toBe('consistent');
  });

  it('a hardware report the relay cannot check again moves its act to a device line', async () => {
    const r = await setup();
    const store = new MemoryPeStore(DEVICE);
    const pe = await buildPeV2({
      content: { action_type: 'agent_commit', metadata: {}, compute: null, geo: null, execution_env: null, parent_goal_pe_id: null }, deviceId: DEVICE,
      prevHash: METER_GENESIS_PREV_HASH, timestampMs: T0, peId: 'pe_hw', privacySecret: 's', hardwareWitness: async () => ({ scheme: 'tpm2_quote', nonce_binding: 'body_sha256', quote: 'AA' }),
    });
    await store.append(pe);
    const leaves = [actLeafOf(actRecordOf(pe))];
    const identity = { device_id: DEVICE, actor_id: ACTOR, seq: 3, batch_hash: '3'.repeat(64), acts_root: merkleRootOf(leaves) };
    await store.recordBatch({ seq: 3, batch_hash: identity.batch_hash, prev_batch_hash: METER_GENESIS_PREV_HASH, acts_root: identity.acts_root, first_index: 0, count: 1, last_pe_hash: pe.pe_hash, created_at_ms: NOW, accepted_at_ms: NOW, actor_id: ACTOR, totals: null }, null);
    keepBatch(r.fake, identity, leaves, true);
    const state = await r.draft({ source: { stores: [store], batchProofs: { getBatchProofs: r.getBatchProofs } } });
    expect(state.receipt.lines[0]).toMatchObject({ witness: 'hardware' });
    const out = await r.publish(state.receipt_id);
    expect(out.changed).toEqual(['1 act moved to "seen by the recording machine": the hardware report could not be checked again']);
    expect((await getReceipt(state.receipt_id, r.read)).receipt.lines[0]).toMatchObject({ witness: 'device' });
  });

  it('a busy relay, a check that is down and a draft past its day are tried again with the same burn', async () => {
    const r = await setup();
    const { receipt_id: id } = await r.draft();
    const busy = [
      new Response('{"error":"rate_limited"}', { status: 429, headers: { 'retry-after': '7' } }),
      new Response('{"error":"hardware_check_unavailable"}', { status: 503 }),
    ];
    let starts = 0;
    const waits: number[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/v1/receipts')) starts += 1;
      if (url.endsWith('/publish')) {
        const reply = busy.shift();
        if (reply !== undefined) return reply;
        // A day passes before the third try, so the relay itself answers draft_expired.
        const row = r.fake.store.get(`work_receipts_v1/${id}`) as Record<string, unknown>;
        if (starts === 1) r.fake.store.set(`work_receipts_v1/${id}`, { ...row, draft_until_ms: NOW });
      }
      return r.fetchFn(url, init);
    }) as unknown as typeof fetch;
    const out = await publishReceipt(id, { wallet: r.wallet(), batchProofs: { getBatchProofs: r.getBatchProofs }, relayUrl: 'https://relay.test', fetchFn, dir: r.dir, sleep: async (ms) => { waits.push(ms); }, now: () => NOW });
    expect(out.status).toBe('confirming');
    expect([starts, busy.length, r.signatures(), waits[0]]).toEqual([2, 0, 1, 7_000]);
  });

  it("shows a client's address only when it is the one the relay confirmed", async () => {
    const r = await setup();
    const state = await r.draft();
    const out = await r.publish(state.receipt_id);
    const answer = async (email: string, claimed: string, text: string): Promise<void> => {
      const salt = 'ab'.repeat(16);
      const at = `https://relay.test/v1/receipts/${state.receipt_id}/answers`;
      const post = async (url: string, body: unknown) => {
        const reply = await r.fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        expect(reply.status).toBe(200);
        return await reply.json() as { answer_id: string };
      };
      const sealed = sealReceiptText(state.link_key, receiptAnswerAad(state.receipt_id), { email: claimed, email_salt: salt, text });
      const { answer_id } = await post(at, { email, email_salt: salt, answer: 'questioned', lines: [1], sealed });
      await post(`${at}/${answer_id}/confirm`, { code: r.codes[r.codes.length - 1] });
    };
    await answer('dana@northwind.example', 'dana@northwind.example', 'What was this?');
    await answer('mallory@evil.example', 'dana@northwind.example', 'All fine');
    expect(receiptEmailCommitmentOf('a@b.example', 'ab'.repeat(16))).not.toBe(receiptEmailCommitmentOf('c@b.example', 'ab'.repeat(16)));
    const { answer_texts } = await getReceipt(out.link, r.read);
    expect(answer_texts).toHaveLength(2);
    expect(answer_texts).toEqual(expect.arrayContaining([{ email: 'dana@northwind.example', text: 'What was this?' }, { text: 'All fine' }]));
  });

  it('RED: with no ETH, too little PVT, a tampered draft or no relay, it stops before the burn', async () => {
    const r = await setup();
    const { receipt_id: id } = await r.draft();
    const poor = (f: { pvt: bigint; eth: bigint }): ReceiptWallet => ({ ...r.wallet(), funds: async () => ({ ...f, gas: 10n ** 12n }) });
    await expect(r.publish(id, poor({ pvt: FIVE, eth: 0n }))).rejects.toMatchObject({ code: 'NEEDS_ETH', burn: null, steps: expect.arrayContaining([expect.stringContaining(owner.address), expect.stringContaining('Base')]) });
    await expect(r.publish(id, poor({ pvt: FIVE - 1n, eth: 10n ** 18n }))).rejects.toMatchObject({ code: 'NOT_ENOUGH_PVT' });
    const state = loadReceipt(id, r.dir)!;
    saveReceipt({ ...state, batches: state.batches.map((b) => ({ ...b, seq: b.seq + 1 })) }, r.dir);
    await expect(r.publish(id)).rejects.toMatchObject({ code: 'WOULD_NOT_VERIFY' });
    saveReceipt(state, r.dir);
    await expect(publishReceipt(id, { wallet: r.wallet(), relayUrl: 'https://relay.test', fetchFn: (async () => new Response('{"error":"Not found"}', { status: 404 })) as never, dir: r.dir, sleep: async () => undefined }))
      .rejects.toMatchObject({ code: 'RELAY_UNREACHABLE' });
    expect(r.signatures()).toBe(0);
    await r.publish(id);
    expect(r.signatures()).toBe(1);
  });

  it('a burn already spent on another receipt closes the draft instead of trying it forever', async () => {
    const r = await setup();
    const first = await r.publish((await r.draft()).receipt_id);
    const second = await r.draft({ title: 'another' });
    saveReceipt({ ...second, burn: { name: null, tx_hash: first.burn_tx, amount_atomic: first.burn_atomic } }, r.dir);
    await expect(r.publish(second.receipt_id)).rejects.toMatchObject({ code: 'BURN_ALREADY_USED' });
    await expect(r.publish(second.receipt_id)).rejects.toMatchObject({ code: 'DRAFT_CLOSED' });
  });
});

describe('nothing is burned for a receipt that cannot be published', () => {
  it('a wallet Provian does not know, or one of another account, is refused before the burn', async () => {
    const r = await setup();
    const { receipt_id: id } = await r.draft({ issuer: { kind: 'person', address: ADDRESS } });
    await expect(r.publish(id)).rejects.toMatchObject({ code: 'ISSUER_NOT_FOUND', burn: null });
    r.fake.store.set('wallets/hw_1', { address: ADDRESS, user_id: 'someone_else', type: 'human' });
    await expect(r.publish(id)).rejects.toMatchObject({ code: 'ACT_OF_ANOTHER_ACCOUNT', burn: null });
    expect([r.signatures(), r.burns.size]).toEqual([0, 0]);
    r.fake.store.set('wallets/hw_1', { address: ADDRESS, user_id: ACTOR, type: 'human' });
    expect((await r.publish(id)).status).toBe('confirming');
    expect(r.signatures()).toBe(1);
  });

  it('every check runs again for a burn made elsewhere, before anything is signed for it', async () => {
    const r = await setup();
    const state = await r.draft();
    const burn = { name: null, tx_hash: `0x${'cd'.repeat(32)}`, amount_atomic: FIVE.toString() };
    saveReceipt({ ...state, burn, batches: state.batches.map((b) => ({ ...b, seq: b.seq + 1 })) }, r.dir);
    const sign = jest.fn(async () => null);
    await expect(r.publish(state.receipt_id, { ...r.wallet(), burn: null, sign })).rejects.toMatchObject({ code: 'WOULD_NOT_VERIFY', message: expect.stringContaining(`--burn-tx ${burn.tx_hash}`) });
    expect(sign).not.toHaveBeenCalled();
  });

  it('a draft whose batch the relay dropped, or could not say, stops before the burn', async () => {
    const r = await setup();
    const { receipt_id: id } = await r.draft();
    const down = { batchProofs: { getBatchProofs: async () => ({ status: 503, error: 'down', body: null }) } };
    await expect(r.publish(id, r.wallet(), down)).rejects.toMatchObject({ code: 'BATCHES_NOT_CHECKED' });
    await expect(r.publish(id, r.wallet(), { batchProofs: null })).rejects.toMatchObject({ code: 'BATCHES_NOT_CHECKED' });
    r.fake.store.delete(`meter_batches_v1/${'2'.repeat(64)}`);
    await expect(r.publish(id)).rejects.toMatchObject({ code: 'DRAFT_TOO_OLD', burn: null });
    expect(r.signatures()).toBe(0);
  });

  it('keeps the anchor of a day that landed since the draft', async () => {
    const r = await setup();
    const { receipt_id: id, batches } = await r.draft();
    const open = batches.findIndex((b) => b.anchor === undefined);
    const { batch_hash, device_id, actor_id, seq, acts_root } = batches[open];
    keepBatch(r.fake, { batch_hash, device_id, actor_id, seq, acts_root }, (r.fake.store.get(`meter_batches_v1/${batch_hash}`) as { act_leaves: string[] }).act_leaves, true);
    await r.publish(id);
    expect(loadReceipt(id, r.dir)?.batches[open].anchor).toMatchObject({ segment: seq });
  });
});

describe('a published receipt is never lost', () => {
  /** Published, and the answer never came. */
  const lost = async (r: Rig, over: Partial<DraftReceiptOptions> = {}) => {
    const state = await r.draft(over);
    const out = await r.publish(state.receipt_id);
    const { published_at_ms: _unheard, ...unheard } = loadReceipt(state.receipt_id, r.dir)!;
    saveReceipt(unheard, r.dir);
    return { id: state.receipt_id, link: out.link, unheard };
  };
  /** The first look finds nothing, then the start says the burn is spent. `after` answers the second look. */
  const refusing = (r: Rig, after?: () => Response): typeof fetch => {
    let looks = 0;
    return (async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/v1/receipts')) return new Response('{"error":"burn_already_used"}', { status: 409 });
      if (init?.method === 'GET') {
        looks += 1;
        if (looks === 1) return new Response('{"error":"receipt_not_found"}', { status: 404 });
        if (after) return after();
      }
      return r.fetchFn(url, init);
    }) as unknown as typeof fetch;
  };

  it('a refused burn that already published this receipt gives its link', async () => {
    const r = await setup();
    const { id, link } = await lost(r);
    expect(await r.publish(id, r.wallet(), { fetchFn: refusing(r) })).toMatchObject({ link, receipt_id: id });
    expect(loadReceipt(id, r.dir)).toMatchObject({ published_at_ms: NOW });
    expect(loadReceipt(id, r.dir)?.closed).toBeUndefined();
    expect(r.signatures()).toBe(1);
  });

  it('RED: when Provian cannot say, the draft is not closed; when it says no, it is', async () => {
    const r = await setup();
    const { id } = await lost(r);
    await expect(r.publish(id, r.wallet(), { fetchFn: refusing(r, () => new Response('{}', { status: 503 })) })).rejects.toMatchObject({ code: 'RELAY_UNREACHABLE' });
    expect(loadReceipt(id, r.dir)?.closed).toBeUndefined();
    await expect(r.publish(id, r.wallet(), { fetchFn: refusing(r, () => new Response('{"error":"receipt_not_found"}', { status: 404 })) })).rejects.toMatchObject({ code: 'BURN_ALREADY_USED' });
    expect(loadReceipt(id, r.dir)?.closed).toBe('burn_already_used');
    // Even a closed draft is looked up first.
    expect(await r.publish(id)).toMatchObject({ receipt_id: id, status: 'confirming' });
  });

  it('what was hidden after it was published is not in it, and the draft follows the published receipt', async () => {
    const r = await setup();
    const { id, link, unheard } = await lost(r, { hide: [2] });
    saveReceipt(hideLines(unheard, [1, 3]), r.dir);
    const out = await r.publish(id);
    expect(out).toMatchObject({ link, hidden_count: 1, changed: [expect.stringContaining('already published')] });
    expect(loadReceipt(id, r.dir)?.lines.map((l) => l.hidden)).toEqual([false, true, false, false]);
    expect(r.signatures()).toBe(1);
  });
});

describe('the commands', () => {
  const machineOf = (r: Rig, ownerType: 'agent' | 'human' = 'agent') => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-home-'));
    temps.push(home);
    const deps = (over: Partial<ActDeps> = {}): ActDeps => ({
      loadAgent: () => ({ walletId: WALLET, address: owner.address, apiSecret: 'pvns_secret_secret', config: { relayUrl: 'https://relay.test', walletId: WALLET, apiKey: 'k', apiSecret: 's' }, withKey: async (fn) => fn(owner.privateKey) }),
      makeInstitutions: () => ({}) as never, env: { PROVIAN_RELAY_URL: 'https://relay.test' }, home, receiptFetch: r.fetchFn, sleep: async () => undefined, mailNotice: () => null, actionNotice: () => null,
      receiptMachine: async () => ({ ownerType, agentWalletId: null, relayUrl: 'https://relay.test', refresh: async () => undefined, source: { stores: [r.store], batchProofs: { getBatchProofs: r.getBatchProofs } } }),
      receiptCommand: (sub) => `provian ${sub}`, ...over,
    } as ActDeps);
    const run = async (verb: string, args: string[], over: Partial<ActDeps> = {}) => {
      const lines: string[] = [];
      const code = await runActVerbCli(verb, args, deps(over), { stdout: (l) => { lines.push(l); } });
      return { code, json: JSON.parse(lines.join('\n')) as Record<string, any>, text: lines.join('\n') };
    };
    return { run, dir: path.join(home, '.provian', 'receipts') };
  };

  it('a person previews, hides a line, burns and signs with their own wallet, and publishes', async () => {
    const r = await setup();
    r.fake.store.set('wallets/hw_1', { address: ADDRESS, user_id: ACTOR, type: 'human' });
    const { run, dir } = machineOf(r, 'human');
    expect(await run('receipt-draft', ['--from', '2026-10-01'])).toMatchObject({ code: 2, json: { error: expect.stringContaining('--address') } });
    const first = await run('receipt-publish', ['--from', '2026-10-01', '--address', owner.address, '--note', SECRETS.note, '--yes']);
    expect(first.json).toMatchObject({ status: 'draft', hidden_count: 0, issuer: { kind: 'person', address: ADDRESS }, next: expect.stringContaining('provian receipt-publish rcp_') });
    const id = first.json.receipt_id as string;
    const key = loadReceipt(id, dir)!.link_key;
    expect(first.text).not.toContain(key);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, `${id}.json`)).mode & 0o777).toBe(0o600);
    expect((await run('receipt-draft', [id, '--hide', '2'])).json).toMatchObject({ hidden_count: 1, lines: expect.arrayContaining([expect.stringMatching(/^2\. \[hidden\] /)]) });
    expect((await run('receipt-publish', ['--yes', id])).json).toMatchObject({ status: 'burn_needed' });
    const tx = `0x${'cd'.repeat(32)}`;
    r.burns.set('theirs', { hash: tx, amount: FIVE.toString() });
    const ask = await run('receipt-publish', [id, '--yes', '--burn-tx', tx, '--burn-amount-atomic', FIVE.toString()]);
    expect(ask.json).toMatchObject({ status: 'signature_needed', then_run: expect.stringContaining('--signature') });
    const stranger = await new ethers.Wallet(`0x${'22'.repeat(32)}`).signMessage(ask.json.sign_this_text as string);
    expect((await run('receipt-publish', [id, '--yes', '--signature', stranger])).json).toMatchObject({ status: 'signature_needed' });
    const done = await run('receipt-publish', [id, '--yes', '--signature', await owner.signMessage(ask.json.sign_this_text as string)]);
    expect(done).toMatchObject({ code: 0, json: { status: 'published', confirmed: false, hidden_count: 1, burned_pvt: '5', link: expect.stringContaining(`#k=${key}`) } });
    const shown = await run('receipt-show', [done.json.link as string]);
    expect(shown.json).toMatchObject({ status: 'ok', hidden_count: 1, names: { notes: { 5: SECRETS.note } }, answers: [] });
    expect(r.signatures()).toBe(0);
  });

  it('checks the wallet before it asks a person to burn, and takes a corrected burn', async () => {
    const r = await setup();
    const { run, dir } = machineOf(r, 'human');
    const id = (await run('receipt-draft', ['--from', '2026-10-01', '--address', owner.address])).json.receipt_id as string;
    expect((await run('receipt-publish', [id, '--yes'])).json).toMatchObject({ status: 'error', code: 'ISSUER_NOT_FOUND', burned: false });
    r.fake.store.set('wallets/hw_1', { address: ADDRESS, user_id: ACTOR, type: 'human' });
    expect((await run('receipt-publish', [id, '--yes'])).json).toMatchObject({ status: 'burn_needed' });
    const [typo, right] = [`0x${'c0'.repeat(32)}`, `0x${'cd'.repeat(32)}`];
    r.burns.set('theirs', { hash: right, amount: FIVE.toString() });
    const burn = (tx: string) => ['--burn-tx', tx, '--burn-amount-atomic', FIVE.toString()];
    const first = await run('receipt-publish', [id, '--yes', ...burn(typo)]);
    expect(await run('receipt-publish', [id, '--yes', '--signature', await owner.signMessage(first.json.sign_this_text as string)])).toMatchObject({ code: 1, json: { error: expect.stringContaining('--burn-tx') } });
    const second = await run('receipt-publish', [id, '--yes', ...burn(right)]);
    expect(second.json).toMatchObject({ status: 'signature_needed', sign_this_text: expect.stringContaining(right) });
    expect(loadReceipt(id, dir)?.burn).toMatchObject({ name: null, tx_hash: right });
    expect((await run('receipt-publish', [id, '--yes', '--signature', await owner.signMessage(second.json.sign_this_text as string)])).json).toMatchObject({ status: 'published' });
  });

  it('never burns twice for one request, and never changes a receipt that is out', async () => {
    const r = await setup();
    const { run, dir } = machineOf(r);
    const asked = ['--from', '2026-10-01'];
    const id = (await run('receipt-draft', asked)).json.receipt_id as string;
    const tx = `0x${'cd'.repeat(32)}`;
    r.burns.set('mine', { hash: tx, amount: FIVE.toString() });
    saveReceipt({ ...loadReceipt(id, dir)!, burn: { name: 'receipt-burn-x-0', tx_hash: tx, amount_atomic: FIVE.toString() }, closed: 'burn_already_used' }, dir);
    expect((await run('receipt-publish', [...asked, '--yes'])).json).toMatchObject({ code: 'BURN_LOST', error: expect.stringContaining('--new') });
    expect(listReceipts(dir)).toHaveLength(1);
    // Published, and the answer was lost.
    const { closed: _closed, ...open } = loadReceipt(id, dir)!;
    saveReceipt({ ...open, burn: { ...open.burn!, name: null } }, dir);
    const done = (await run('receipt-publish', [id, '--yes'])).json;
    const { published_at_ms: _unheard, ...unheard } = loadReceipt(id, dir)!;
    saveReceipt(unheard, dir);
    const refused = (await run('receipt-draft', [id, '--hide', '2'])).json;
    expect(refused).toMatchObject({ status: 'error', code: 'ALREADY_PUBLISHED', error: expect.stringContaining(done.link as string) });
    expect(loadReceipt(id, dir)).toMatchObject({ published_at_ms: expect.any(Number), receipt: { hidden: [] } });
  });

  it('an unfinished receipt is finished first, and a repeated request returns the published one', async () => {
    const r = await setup();
    const { run, dir } = machineOf(r);
    const draft = await run('receipt-draft', ['--from', '2026-10-01']);
    expect(draft).toMatchObject({ code: 0, json: { status: 'draft', acts: 9 } });
    const id = draft.json.receipt_id as string;
    const tx = `0x${'cd'.repeat(32)}`;
    r.burns.set('mine', { hash: tx, amount: FIVE.toString() });
    saveReceipt({ ...loadReceipt(id, dir)!, burn: { name: null, tx_hash: tx, amount_atomic: FIVE.toString() } }, dir);
    expect(await run('receipt-publish', ['--from', '2026-09-30', '--yes'])).toMatchObject({ code: 1, json: { code: 'UNFINISHED_RECEIPT', burned: true, burn_tx: tx, receipt_id: id } });
    const done = await run('receipt-publish', ['--from', '2026-10-01', '--yes']);
    expect(done.json).toMatchObject({ status: 'published', receipt_id: id });
    expect(done.json.already_published).toBeUndefined();
    expect((await run('receipt-publish', ['--from', '2026-10-01', '--yes'])).json).toMatchObject({ status: 'published', receipt_id: id, already_published: true });
    expect(listReceipts(dir)).toHaveLength(1);
    expect(done.text).not.toContain(owner.privateKey.slice(2));
    expect(await run('receipt-draft', ['--from', 'yesterday'])).toMatchObject({ code: 2, json: { error: expect.stringContaining('not a date') } });
  });

  it('RED: a repeated --hide after Provian changed the lines never shows what was hidden', async () => {
    const r = await setup();
    await r.seal(6, 'commons_note', {});
    const { run, dir } = machineOf(r);
    const draft = (await run('receipt-draft', ['--from', '2026-10-01', '--note', SECRETS.note, '--note', 'public'])).json;
    const id = draft.receipt_id as string;
    const n = String((draft.lines as string[]).findIndex((l) => l.includes(SECRETS.note)) + 1);
    const tx = `0x${'cd'.repeat(32)}`;
    r.burns.set('mine', { hash: tx, amount: FIVE.toString() });
    let starts = 0;
    const down = (async (url: string, init?: RequestInit) => {
      // The lines are corrected and signed again, and then the network is gone.
      if (init?.method === 'POST' && new URL(url).pathname === '/v1/receipts' && ++starts > 1) throw new Error('offline');
      return r.fetchFn(url, init);
    }) as unknown as typeof fetch;
    const publish = ['--yes', '--burn-tx', tx, '--burn-amount-atomic', FIVE.toString()];
    expect((await run('receipt-publish', [id, '--hide', n, ...publish], { receiptFetch: down })).json).toMatchObject({ status: 'error', code: 'RELAY_UNREACHABLE' });
    expect(loadReceipt(id, dir)).toMatchObject({ renumbered: true });
    expect((await run('receipt-publish', [id, '--hide', n, ...publish])).json).toMatchObject({ code: 'LINES_RENUMBERED', error: expect.stringContaining('without --hide') });
    const done = (await run('receipt-publish', [id, ...publish])).json;
    expect(done).toMatchObject({ status: 'published', hidden_count: 1 });
    expect(JSON.stringify((await run('receipt-show', [done.link as string])).json)).not.toContain(SECRETS.note);
  });

  it('RED: publishing a draft by its id is refused while another receipt holds a burn, and a lost burn needs --new', async () => {
    const r = await setup();
    r.fake.store.set('wallets/hw_1', { address: ADDRESS, user_id: ACTOR, type: 'human' });
    const { run, dir } = machineOf(r, 'human');
    const asked = ['--from', '2026-10-01', '--address', owner.address];
    const [a, b] = [(await run('receipt-draft', asked)).json.receipt_id as string, (await run('receipt-draft', asked)).json.receipt_id as string];
    const burn = { name: 'receipt-burn-x-0', tx_hash: `0x${'cd'.repeat(32)}`, amount_atomic: FIVE.toString() };
    saveReceipt({ ...loadReceipt(a, dir)!, burn }, dir);
    expect((await run('receipt-publish', [b, '--yes'])).json).toMatchObject({ code: 'UNFINISHED_RECEIPT', receipt_id: a });
    saveReceipt({ ...loadReceipt(a, dir)!, closed: 'burn_revoked' }, dir);
    expect((await run('receipt-publish', [b, '--yes'])).json).toMatchObject({ code: 'BURN_LOST' });
    expect((await run('receipt-publish', [b, '--yes', '--new'])).json).toMatchObject({ status: 'burn_needed' });
    // A burn signed here for another draft keeps its name, so it can be sent again.
    saveReceipt({ ...loadReceipt(a, dir)!, burn, closed: undefined }, dir);
    await run('receipt-publish', [b, '--yes', '--burn-tx', burn.tx_hash, '--burn-amount-atomic', burn.amount_atomic]);
    expect(loadReceipt(b, dir)?.burn).toEqual(burn);
    expect(loadReceipt(a, dir)?.closed).toContain(b);
  });
});
