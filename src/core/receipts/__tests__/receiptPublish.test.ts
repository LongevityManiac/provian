/**
 * Publishing from the app against the relay's own code: the draft goes in through the three routes'
 * functions and the evidence that comes out passes the SDK's published verifier. Then the ways a burn
 * can go wrong: a crash, a lost reply, a revert, another product's burn, an empty wallet.
 */
import { createHash, generateKeyPairSync } from 'node:crypto';
import { resolve } from 'node:path';
import { Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const feePost = vi.hoisted(() => vi.fn());
vi.mock('expo/fetch', () => ({ fetch: feePost }));

// The relay's packages are not installed for the app's tests. Its receipt code runs over the relay's
// own in-memory Firestore; only the store's encryption and the packages it opens are left out.
vi.mock('firebase-admin/firestore', () => ({ Timestamp: { fromMillis: (ms: number) => ({ toMillis: () => ms }) }, FieldValue: { delete: () => null } }));
vi.mock('../../../../provian-backend/src/core/provenance/private-store', () => ({}));
vi.mock('../../../../provian-backend/src/core/presentation/burn-finality', () => ({}));
vi.mock('../../../../provian-backend/src/core/observability/ops-counters', () => ({}));
vi.mock('../../../../provian-backend/src/core/meter/meter-store', () => ({ METER_ACT_KEYS_COLLECTION: 'meter_act_keys_v1', METER_BATCHES_COLLECTION: 'meter_batches_v1' }));

import { ChainNonceError } from '../../security/chainNonce';
import { receiptAnswerAad, receiptEmailCommitmentOf, verifyReceiptEvidence, type ReceiptCrypto, type ReceiptEvidence } from '../../meter/receipt-wire';
import { findPendingBurn, listPendingBurns, listPurposedBurns, obtainBroadcastBurn, obtainPurposedBurn } from '../../presentation/pendingBurns';
import { draftReceipt, hiddenCount, lineOf, ReceiptBuildError, sealDraft, sealReceiptText, setHidden, setNames, type DraftRequest, type ReceiptState } from '../receiptBuild';
import {
    adoptFreeBurn, burnPlan, deletedButPublished, discardReceipt, lookAtDeleted, openDraft, publishReceipt, publishStageOf, readReceipt, receiptParts, receiptPurpose, ReceiptPublishError, RECEIPT_MIN_BURN_ATOMIC, watchPublish,
    type PublishDeps, type Reply,
} from '../receiptPublish';
import { ReceiptStore } from '../receiptStore';
import { receiptDigestOf, receiptSigningText } from '../../meter/receipt-wire';
import { memoryFiles, NOW, person, relayRow, REPO, START, USER, WINDOW, type Person } from './receiptTestkit';

type Row = Record<string, unknown>;
interface RelayDeps {
    readonly db: unknown; readonly env: NodeJS.ProcessEnv; readonly now: () => number; readonly readAnchorRoot: () => Promise<null>;
    readonly recordBurn: (deps: unknown, p: { walletId: string; amountAtomic: string; txHash: string }) => Promise<Row>;
}
interface RelayReceipts {
    preflightReceipt(db: unknown, body: unknown): Promise<Row>;
    startReceipt(deps: RelayDeps, body: unknown): Promise<Row>;
    putActs(deps: RelayDeps, id: string, token: string, body: unknown): Promise<Row>;
    publishReceipt(deps: RelayDeps, id: string, token: string, body: unknown): Promise<Row>;
    evidenceText(db: unknown, row: unknown): AsyncGenerator<string>;
}
interface RelayStore { readPublished(db: unknown, id: string): Promise<{ status: string; digest: string; published_at_ms: number; receipt_json: string }> }
const at = (path: string): string => resolve(__dirname, '../../../../', path);
const { createFakeFirestore } = await import(at('provian-backend/src/core/pvt/__test-helpers__/fake-firestore.ts')) as { createFakeFirestore(): { store: Map<string, Row> } };
const relayCode = await import(at('provian-backend/src/core/receipts/publish.ts')) as RelayReceipts;
const { readPublished } = await import(at('provian-backend/src/core/receipts/store.ts')) as RelayStore;
const { nodeReceiptCrypto } = await import(at('provian-agent-sdk/src/receipt.ts')) as { nodeReceiptCrypto: ReceiptCrypto };

const owner = new Wallet(`0x${'11'.repeat(32)}`);
const ADDRESS = owner.address;
const TOKEN = `0x${'ab'.repeat(20)}`;
const FIVE = RECEIPT_MIN_BURN_ATOMIC;
const pair = generateKeyPairSync('ed25519');
const env = { ATTESTATION_SIGNING_KEY: JSON.stringify({ ...pair.privateKey.export({ format: 'jwk' }), kid: 'k1' }) } as unknown as NodeJS.ProcessEnv;
const PINS = { keys: { k1: (pair.publicKey.export({ format: 'jwk' }) as { x: string }).x }, minimumBurnAtomic: FIVE.toString() };

function memory() {
    const held = new Map<string, string>();
    return { held, getItem: async (k: string) => held.get(k) ?? null, setItem: async (k: string, v: string) => { held.set(k, v); } };
}

/** Base, as far as a burn goes: the journal signs one transaction per operation, and a mined one is a burn. */
class Chain {
    readonly byOperation = new Map<string, { hash: string; amount: string }>();
    readonly mined = new Map<string, 'mined' | 'reverted' | 'pending'>();
    prompts = 0;
    /** What each approval said it burns. */
    readonly said: (bigint | null)[] = [];
    /** Runs at each point the app could die. */
    onSend: (hash: string) => void = () => undefined;
    lands: 'mined' | 'reverted' | 'pending' = 'mined';
    conflictOnce = false;

    approve: PublishDeps['approve'] = async (run, burning) => {
        this.prompts += 1;
        this.said.push(burning);
        return run({
            burn: async (pvt, operationId, onSigned) => {
                const amount = (BigInt(Math.round(Number(pvt) * 1e6)) * 10n ** 12n).toString();
                const held = this.byOperation.get(operationId);
                if (held !== undefined && held.amount !== amount) throw new Error('OPERATION_MISMATCH');
                if (this.conflictOnce) {
                    this.conflictOnce = false;
                    throw new ChainNonceError('NONCE_CONFLICT', operationId);
                }
                const hash = held?.hash ?? `0x${createHash('sha256').update(`${operationId}`).digest('hex')}`;
                await onSigned(hash);
                this.byOperation.set(operationId, { hash, amount });
                this.mined.set(hash, this.lands);
                this.onSend(hash);
                return { txHash: hash, amountAtomic: amount };
            },
            sign: (text) => owner.signMessage(text),
        });
    };
    outcome: PublishDeps['burnOutcome'] = async (hash) => this.mined.get(hash) ?? 'unknown';
    get burns(): number {
        return [...this.mined.values()].filter((s) => s === 'mined').length;
    }
}

async function world(request: Partial<DraftRequest> = {}, options: { verified?: boolean } = {}) {
    const who: Person = await person(options);
    const fake = createFakeFirestore();
    fake.store.set('wallets/hw_1', { address: ADDRESS.toLowerCase(), user_id: USER, type: 'human' });
    for (const b of who.batches) fake.store.set(`meter_batches_v1/${b.hash}`, relayRow(b));
    const chain = new Chain();
    const deps: RelayDeps = {
        db: fake, env, now: () => NOW, readAnchorRoot: async () => null,
        recordBurn: async (_d, p) => {
            const state = chain.mined.get(p.txHash);
            if (state !== 'mined') return { ok: false, status: 400, error: 'x', reason: state === 'reverted' ? 'tx_failed' : 'tx_not_found' };
            const burnId = createHash('sha256').update(`base:${p.txHash}`).digest('hex');
            fake.store.set(`pvt_burn_records/${burnId}`, { status: 'recorded', verified: true, wallet_id: p.walletId, amount_atomic: p.amountAtomic, token_address: TOKEN, finality: 'final' });
            return { ok: true, burnId, verified: true };
        },
    };
    const evidence = async (id: string): Promise<ReceiptEvidence> => {
        let text = '';
        for await (const piece of relayCode.evidenceText(deps.db, await readPublished(deps.db, id))) text += piece;
        return JSON.parse(text) as ReceiptEvidence;
    };
    const calls: string[] = [];
    /** The route's own error shape, around the relay's own functions. A reply can be lost after the work is done. */
    let lose: RegExp | null = null;
    /** A higher minimum than the relay's own, when set. */
    let least: string | null = null;
    /** Replies the relay gives instead of doing the work, by call. */
    const next = new Map<string, Reply[]>();
    const relay: PublishDeps['relay'] = async (method, suffix, sent, token = ''): Promise<Reply> => {
        const body = sent === undefined ? undefined : JSON.parse(JSON.stringify(sent)) as unknown;
        const id = /^\/(rcp_[0-9a-f]{32})/.exec(suffix)?.[1] ?? '';
        const what = `${method} ${suffix === '' ? 'start' : id === '' ? suffix : suffix.replace(id, 'id')}`;
        calls.push(what);
        const answer = async (): Promise<Reply> => {
            try {
                if (suffix.endsWith('/evidence')) return { status: 200, retryAfterMs: null, body: { ...await evidence(id) } };
                if (method === 'GET') {
                    const row = await readPublished(deps.db, id);
                    return { status: 200, retryAfterMs: null, body: { status: row.status, digest: row.digest, published_at_ms: row.published_at_ms, receipt: JSON.parse(row.receipt_json), answers } };
                }
                if (suffix === '/preflight') {
                    const asked = await relayCode.preflightReceipt(deps.db, body);
                    return { status: 200, body: { ...asked, ...(least === null ? {} : { minimum_burn_atomic: least }) }, retryAfterMs: null };
                }
                const result = suffix === '' ? await relayCode.startReceipt(deps, body)
                    : suffix.endsWith('/acts') ? await relayCode.putActs(deps, id, token, body) : await relayCode.publishReceipt(deps, id, token, body);
                return { status: 200, body: { ...result }, retryAfterMs: null };
            } catch (error) {
                const { status, reason, acts } = error as { status?: number; reason?: string; acts?: string[] };
                if (status === undefined) throw error;
                return { status, body: { error: reason, ...(acts !== undefined ? { acts } : {}) }, retryAfterMs: null };
            }
        };
        const scripted = next.get(what)?.shift();
        const reply = scripted ?? await answer();
        if (lose?.test(what)) throw new Error('network request failed');
        return reply;
    };
    const answers: unknown[] = [];
    const files = memoryFiles();
    const store = new ReceiptStore(files);
    const storage = memory();
    const app: PublishDeps = {
        store, address: ADDRESS, accountId: async () => USER, approve: chain.approve, burnOutcome: chain.outcome, burnStorage: storage,
        baseBalance: async () => 10n ** 15n,
        funds: async () => ({ pvt: 6n * 10n ** 18n, eth: 10n ** 15n, gas: 10n ** 12n }), shownFloorAtomic: FIVE,
        openBatches: async (hashes) => ({
            missing: new Set(hashes.filter((h) => !fake.store.has(`meter_batches_v1/${h}`))),
            found: new Map(hashes.flatMap((h) => {
                const row = fake.store.get(`meter_batches_v1/${h}`) as { batch_leaf: string } | undefined;
                return row === undefined ? [] : [[h, { batch_leaf: row.batch_leaf, anchor: null }] as const];
            })),
        }),
        relay, now: () => NOW, sleep: async () => undefined,
    };
    const collected = await who.collect();
    const make = async (more: Partial<DraftRequest> = {}): Promise<ReceiptState> => {
        const made = draftReceipt({ collected, request: { ...WINDOW, ...request, ...more }, address: ADDRESS, actorId: USER, open: null, now: NOW });
        await store.save(made);
        return made;
    };
    const publish = (id: string, over: Partial<PublishDeps> = {}) => publishReceipt(id, { ...app, ...over });
    return { who, fake, chain, app, make, publish, evidence, storage, store, files, calls, answers, next, setLose: (v: RegExp | null) => { lose = v; }, setLeast: (v: bigint) => { least = v.toString(); } };
}
const code = (run: Promise<unknown>): Promise<string> => run.then(() => 'published', (e: unknown) => (e instanceof ReceiptPublishError ? `${e.code}${e.burned ? ' burned' : ''}` : e instanceof ReceiptBuildError ? e.code : String(e)));

let w: Awaited<ReturnType<typeof world>>;
beforeEach(async () => { w = await world(); });

describe('app to relay to verifier', () => {
    it('publishes with one approval and one burn, and the evidence passes the SDK\'s verifier', async () => {
        const made = await w.make();
        const draft = setHidden(setNames(made, { title: 'December', client: 'Dana Ltd', project: REPO }), 3, true);
        await w.store.save(draft);
        const { link, state } = await w.publish(draft.receipt_id);
        expect(link).toBe(`https://provian.ai/receipt?id=${draft.receipt_id}#k=${draft.link_key}`);
        expect(state.published).toMatchObject({ status: 'confirming', at_ms: NOW });
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
        const file = JSON.parse(JSON.stringify(await w.evidence(draft.receipt_id))) as ReceiptEvidence;
        const report = await verifyReceiptEvidence(file, PINS, nodeReceiptCrypto, null);
        expect(report.checks.filter((c) => c.result === 'fail')).toEqual([]);
        expect(report.hidden_count).toBe(1);
        // Nothing private left the app: not the names, not the repository, not the link key.
        const sent = JSON.stringify([...w.fake.store.entries()]);
        for (const secret of ['Dana', 'December', draft.link_key]) expect(sent).not.toContain(secret);
        expect(JSON.stringify(file)).not.toContain(REPO);
        expect(await listPurposedBurns(ADDRESS, w.storage)).toEqual([]);
        // Control: the same file with one count changed fails the same check.
        const line = file.receipt.lines[0];
        const forged = { ...file, receipt: { ...file.receipt, lines: [{ ...line, count: 6 }, ...file.receipt.lines.slice(1)] } };
        expect((await verifyReceiptEvidence(forged, PINS, nodeReceiptCrypto, null)).verdict).toBe('failed');
    });

    it('publishes a receipt with no acts, only figures and notes another app brought, and it verifies as proving nothing', async () => {
        const made = await w.make({
            asked: {
                host: 'work.example.com', records: [], request: {
                    v: 1, app: 'Example', return_url: 'https://work.example.com/back', state: 's1', from_ms: WINDOW.fromMs, to_ms: NOW,
                    figures: [{ from_ms: START, to_ms: NOW, measures: { active_ms: 60_000 } }], notes: ['Both parts done.'],
                },
            },
        });
        expect([made.acts.length, made.batches.length, made.lines.map((l) => l.kind)]).toEqual([0, 0, ['measure', 'note']]);
        const { state } = await w.publish(made.receipt_id);
        // No act waits for Base, so there is nothing left to confirm.
        expect(state.published?.status).toBe('confirmed');
        expect(state.asker?.return_url).toBe('https://work.example.com/back');
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
        const file = JSON.parse(JSON.stringify(await w.evidence(made.receipt_id))) as ReceiptEvidence;
        const report = await verifyReceiptEvidence(file, PINS, nodeReceiptCrypto, null);
        expect(report.checks.filter((c) => c.result === 'fail')).toEqual([]);
        expect(file.receipt.lines.map((l) => l.witness)).toEqual(['recorder', 'owner']);
        // Opening it again neither burns nor publishes a second time.
        await w.publish(made.receipt_id);
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
        // Control: a figure changed after signing fails.
        const forged = { ...file, receipt: { ...file.receipt, lines: file.receipt.lines.map((l) => (l.kind === 'measure' ? { ...l, measures: { active_ms: 90_000 } } : l)) } };
        expect((await verifyReceiptEvidence(forged, PINS, nodeReceiptCrypto, null)).verdict).toBe('failed');
    });

    it('keeps every upload within the relay\'s limits, each act whole', async () => {
        const s = await w.make();
        const many = Array.from({ length: 900 }, () => 0);
        const big: ReceiptState = { ...s, acts: [{ ...s.acts[0], act: { ...s.acts[0].act, pricing: { filler: 'x'.repeat(900) } } }], lines: [{ kind: 'work', witness: 'device', salt: '0'.repeat(32), hidden: false, acts: many }] };
        const parts = receiptParts(big);
        expect(parts.length).toBeGreaterThan(3);
        expect(parts.every((p) => JSON.stringify({ part: 119, ...p }).length < 200_000)).toBe(true);
        expect(parts.flatMap((p) => p.acts)).toHaveLength(900);
        expect(parts.every((p) => p.acts.every((a) => p.batches[a.batch].batch_hash === s.batches[0].batch_hash))).toBe(true);
    });

    it('reads the client\'s answers with the link key, and only with it', async () => {
        const { receipt_id, link_key } = await w.make();
        await w.publish(receipt_id);
        const digest = (await w.store.load(receipt_id))?.published?.digest;
        const email_commitment = receiptEmailCommitmentOf('dana@client.example', '7'.repeat(32));
        const jws = `e30.${Buffer.from(JSON.stringify({ receipt_id, digest, answer: 'questioned', lines: [1], answered_at_ms: NOW, email_commitment })).toString('base64url')}.AA`;
        w.answers.push({ statement: jws, sealed: sealReceiptText(link_key, receiptAnswerAad(receipt_id), { email: 'dana@client.example', email_salt: '7'.repeat(32), text: 'Which day?' }) });
        const view = await readReceipt(receipt_id, link_key, w.app.relay);
        expect(view?.answers).toEqual([{ answer: 'questioned', lines: [1], answered_at_ms: NOW, opened: true, email: 'dana@client.example', text: 'Which day?' }]);
        const other = await readReceipt(receipt_id, 'A'.repeat(43), w.app.relay);
        expect(other?.answers[0]).toMatchObject({ opened: false, email: null, text: null });
        // RED: an address other than the one that took the code is never shown.
        w.answers[0] = { statement: jws, sealed: sealReceiptText(link_key, receiptAnswerAad(receipt_id), { email: 'ceo@client.example', email_salt: '7'.repeat(32), text: 'Approved' }) };
        expect((await readReceipt(receipt_id, link_key, w.app.relay))?.answers[0]).toMatchObject({ opened: true, email: null, text: 'Approved' });
    });
});

describe('nothing is burned for a receipt that can\'t be published', () => {
    it.each([
        ['no ETH on Base', { funds: async () => ({ pvt: 10n ** 20n, eth: 1n, gas: 2n }) }, 'NEEDS_ETH'],
        ['too little PVT', { funds: async () => ({ pvt: FIVE - 1n, eth: 0n, gas: 2n }) }, 'NOT_ENOUGH_PVT'],
        ['a balance that can\'t be read', { funds: async () => { throw new Error('rpc'); } }, 'BALANCE_UNKNOWN'],
        ['a burn other than the one shown', { shownFloorAtomic: 2n * FIVE }, 'FLOOR_CHANGED'],
        ['another wallet', { address: `0x${'9'.repeat(40)}` }, 'WRONG_WALLET'],
        ['an account the relay does not have', { accountId: async () => null }, 'ACCOUNT_NOT_READY'],
        ['a batch the relay does not know', { openBatches: async () => ({ missing: new Set<string>(), found: new Map() }) }, 'BATCH_UNKNOWN'],
        ['a relay that is away', { relay: async () => { throw new Error('offline'); } }, 'RELAY_UNREACHABLE'],
        ['a relay without the routes', { relay: async () => ({ status: 404, body: {}, retryAfterMs: null }) }, 'RELAY_UNREACHABLE'],
    ] as [string, Partial<PublishDeps>, string][])('RED: %s', async (_name, over, expected) => {
        const { receipt_id } = await w.make();
        expect(await code(w.publish(receipt_id, over))).toBe(expected);
        expect([w.chain.prompts, w.chain.burns]).toEqual([0, 0]);
        // Control: the same draft publishes once the one thing is right.
        expect(await code(w.publish(receipt_id))).toBe('published');
    });

    it('RED: a draft that would fail the verifier stops before the approval', async () => {
        const s = await w.make();
        const broken = { ...s, acts: s.acts.map((a, i) => (i === 0 ? { ...a, act: { ...a.act, timestamp: a.act.timestamp + 1 } } : a)) };
        await w.store.save(broken);
        expect(await code(w.publish(s.receipt_id))).toBe('WOULD_NOT_VERIFY');
        expect(w.chain.prompts).toBe(0);
    });
});

describe('a receipt request with a network fee', () => {
    const host = 'studio.example';
    const url = 'https://studio.example/fee';
    const make = () => w.make({ asked: { host, request: {
        v: 1, app: 'Studio', state: 'invoice-1', network_fee: url, return_url: 'https://studio.example/back',
        from_ms: WINDOW.fromMs, to_ms: NOW, client: 'Private client',
    } } });
    const short = { pvt: FIVE, eth: 1n, gas: 11n };
    const funded = { ...short, eth: short.gas };
    beforeEach(() => { feePost.mockReset(); });

    it('two presses wait for Base together, repeat only a waiting call, recheck and approve once', async () => {
        const draft = await make();
        expect((await w.store.load(draft.receipt_id))?.asker?.network_fee).toBe(url);
        const order: string[] = [];
        for (const status of ['waiting', 'sent']) feePost.mockImplementationOnce(async () => {
            order.push(status);
            return Response.json({ v: 1, status });
        });
        let reads = 0;
        const deps: Partial<PublishDeps> = {
            openBatches: (hashes) => { order.push('proofs'); return w.app.openBatches(hashes); },
            funds: async () => { order.push('funds'); return reads < 3 ? short : funded; },
            baseBalance: async (address) => {
                order.push(address);
                return ++reads < 3 ? 1n : 11n;
            },
            approve: (run, amount) => { order.push('approval'); return w.app.approve(run, amount); },
        };
        const first = w.publish(draft.receipt_id, deps);
        expect(w.publish(draft.receipt_id, deps)).toBe(first);
        await first;
        const wallet = draft.issuer.address;
        expect(order).toEqual(['proofs', 'funds', 'waiting', wallet, 'sent', wallet, wallet, 'proofs', 'funds', 'approval']);
        expect(w.calls.filter((call) => call === 'POST /preflight')).toHaveLength(2);
        expect(feePost.mock.calls.map(([at, init]) => [at, JSON.parse(init.body)])).toEqual(
            Array(2).fill([url, { v: 1, state: 'invoice-1', address: wallet, need_wei: '11' }]),
        );
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
    });

    it.each(['unknown', 'not_covered', 'no_pvt', 'try_later', 'offline', 'enough'])('only the wallet decides after %s', async (answer) => {
        const { receipt_id } = await make();
        feePost.mockImplementation(async () => {
            if (answer === 'offline') throw new Error('offline');
            return Response.json(answer === 'enough' ? { v: 1, status: answer } : { error: answer });
        });
        expect(await code(w.publish(receipt_id, { funds: async () => short }))).toBe('NEEDS_ETH');
        expect([w.chain.prompts, w.chain.burns]).toEqual([0, 0]);
        expect(await code(w.publish(receipt_id, { funds: async () => funded }))).toBe('published');
        expect(feePost).toHaveBeenCalledTimes(2);
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
    });

    it('makes no call on a failed preflight, missing proof, bad rehearsal or PVT shortage', async () => {
        const s = await make();
        const run = (over: Partial<PublishDeps>) => code(w.publish(s.receipt_id, over));
        expect(await run({ shownFloorAtomic: FIVE * 2n })).toBe('FLOOR_CHANGED');
        expect(await run({ openBatches: async () => null })).toBe('RELAY_UNREACHABLE');
        expect(await run({ funds: async () => ({ ...short, pvt: FIVE - 1n }) })).toBe('NOT_ENOUGH_PVT');
        await w.store.save({ ...s, acts: s.acts.map((a, i) => i === 0 ? { ...a, act: { ...a.act, timestamp: a.act.timestamp + 1 } } : a) });
        expect(await run({})).toBe('WOULD_NOT_VERIFY');
        expect(feePost).not.toHaveBeenCalled();
        expect(w.chain.prompts).toBe(0);
    });

    it('stops before approval when the ETH never arrives, and allows a retry', async () => {
        const { receipt_id } = await make();
        feePost.mockImplementation(async () => Response.json({ v: 1, status: 'sent' }));
        const sleep = vi.fn(async (_ms: number) => undefined);
        const baseBalance = vi.fn(async () => 1n);
        expect(await code(w.publish(receipt_id, { funds: async () => short, baseBalance, sleep }))).toBe('NEEDS_ETH');
        expect(sleep.mock.calls.reduce((sum, [ms]) => sum + ms, 0)).toBe(60_000);
        expect(feePost).toHaveBeenCalledTimes(1);
        expect([w.chain.prompts, w.chain.burns]).toEqual([0, 0]);
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
    });

    it('a sent reply cannot override a new shortage or a changed minimum', async () => {
        const { receipt_id } = await make();
        feePost.mockImplementation(async () => Response.json({ v: 1, status: 'sent' }));
        for (const [after, problem] of [[short, 'NEEDS_ETH'], [{ ...funded, pvt: 0n }, 'NOT_ENOUGH_PVT']] as const) {
            const funds = vi.fn().mockResolvedValueOnce(short).mockResolvedValueOnce(after);
            expect(await code(w.publish(receipt_id, { funds }))).toBe(problem);
        }
        feePost.mockImplementationOnce(async () => {
            w.setLeast(FIVE * 2n);
            return Response.json({ v: 1, status: 'sent' });
        });
        expect(await code(w.publish(receipt_id))).toBe('FLOOR_CHANGED');
        expect([w.chain.prompts, w.chain.burns]).toEqual([0, 0]);
    });

    it('never asks again for a burn saved before a crash, even when Base does not know it yet', async () => {
        const { receipt_id } = await make();
        feePost.mockResolvedValueOnce(Response.json({ v: 1, status: 'enough' }));
        w.chain.onSend = () => { throw new Error('app closed'); };
        expect(await code(w.publish(receipt_id))).toBe('BURN_NOT_FINISHED');
        w.chain.onSend = () => undefined;
        w.chain.mined.clear();
        expect(await code(w.publish(receipt_id, { funds: async () => short }))).toBe('NEEDS_ETH burned');
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect(feePost).toHaveBeenCalledTimes(1);
        expect([w.chain.byOperation.size, w.chain.burns]).toEqual([1, 1]);
    });

    it('makes the identical burn and owner signature with or without the fee offer', async () => {
        const draft = await make();
        if (!draft.asker) throw Error();
        const { network_fee: _fee, ...asker } = draft.asker;
        const control = await world();
        for (const [key, row] of w.fake.store) control.fake.store.set(key, row);
        await control.store.save({ ...draft, asker });
        // Match the random IV of the private names across the two independent stores.
        const random = crypto.getRandomValues.bind(crypto);
        vi.spyOn(crypto, 'getRandomValues').mockImplementation((bytes) =>
            bytes instanceof Uint8Array && bytes.length === 12 ? Object.assign(bytes, new Uint8Array(12)) : random(bytes));
        const plain = await control.publish(draft.receipt_id);
        expect(feePost).not.toHaveBeenCalled();
        feePost.mockResolvedValueOnce(Response.json({ v: 1, status: 'sent' }));
        const paid = await w.publish(draft.receipt_id);
        expect(feePost).toHaveBeenCalledTimes(1);
        expect(control.chain.byOperation.size).toBe(1);
        expect(w.chain.byOperation).toEqual(control.chain.byOperation);
        expect(plain.state.signed?.signature).toMatch(/^0x[0-9a-f]{130}$/);
        expect(paid.state.burn).toEqual(plain.state.burn);
        expect(paid.state.signed).toEqual(plain.state.signed);
    });
});

describe('before the burn', () => {
    it('asks the relay about the account first, then for the open proofs, then burns', async () => {
        const made = await w.make();
        const order: string[] = [];
        const relay: PublishDeps['relay'] = async (method, suffix, body, token) => {
            order.push(suffix.replace(made.receipt_id, 'id') || 'start');
            return w.app.relay(method, suffix, body, token);
        };
        const openBatches: PublishDeps['openBatches'] = async (h) => { order.push('proofs'); return w.app.openBatches(h); };
        const approve: PublishDeps['approve'] = async (run, burning) => { order.push('burn'); return w.app.approve(run, burning); };
        expect(await code(w.publish(made.receipt_id, { relay, openBatches, approve }))).toBe('published');
        expect(order.slice(0, 5)).toEqual(['/id', '/preflight', 'proofs', 'burn', 'start']);
    });

    it.each([['issuer_not_found', `wallets/hw_1`, null], ['act_of_another_account', 'wallets/hw_1', 'user_2']] as const)('RED: %s burns nothing', async (_reason, key, user) => {
        const { receipt_id } = await w.make();
        const row = w.fake.store.get(key) as Row;
        if (user === null) w.fake.store.delete(key);
        else w.fake.store.set(key, { ...row, user_id: user });
        expect(await code(w.publish(receipt_id))).toBe('ACCOUNT_NOT_READY');
        expect([w.chain.prompts, w.chain.burns]).toEqual([0, 0]);
        w.fake.store.set(key, row);
        expect(await code(w.publish(receipt_id))).toBe('published');
    });

    it('burns exactly what the relay asks for, and only after the person was shown it', async () => {
        const { receipt_id } = await w.make();
        w.setLeast(6n * 10n ** 18n);
        expect(await code(w.publish(receipt_id))).toBe('FLOOR_CHANGED');
        expect(await code(w.publish(receipt_id, { shownFloorAtomic: 6n * 10n ** 18n }))).toBe('published');
        expect((await w.evidence(receipt_id)).burn.amount_atomic).toBe((6n * 10n ** 18n).toString());
    });

    it('saves a proof that has reached Base since the draft was made', async () => {
        const made = await w.make();
        const open = made.batches.findIndex((b) => b.anchor === undefined);
        expect(open).toBeGreaterThanOrEqual(0);
        const anchor = { day: '2026-12-30', segment: 2, proof: [], merkle_root: `0x${'AB'.repeat(32)}` };
        const openBatches: PublishDeps['openBatches'] = async (hashes) => {
            const known = await w.app.openBatches(hashes);
            return known && { missing: known.missing, found: new Map([...known.found].map(([h, r]) => [h, { ...r, anchor }])) };
        };
        // The stand-in root does not fold, so the rehearsal stops it: the new proof is what was checked.
        expect(await code(w.publish(made.receipt_id, { openBatches }))).toBe('WOULD_NOT_VERIFY');
        expect((await w.store.load(made.receipt_id))?.batches[open].anchor).toEqual({ ...anchor, merkle_root: anchor.merkle_root.toLowerCase() });
        expect(w.chain.burns).toBe(0);
    });
});

describe('after the burn', () => {
    const says = (status: number, error: string): Reply => ({ status, body: { error }, retryAfterMs: null });

    it.each([['burn_already_used', 409], ['burn_not_verified', 400], ['batch_unknown', 409], ['burn_revoked', 409]] as const)('RED: %s is not believed when the receipt is already published', async (reason, status) => {
        const { receipt_id } = await w.make();
        w.setLose(/id\/publish$/);
        await code(w.publish(receipt_id));
        w.setLose(null);
        // The first look misses it, and the relay then refuses the repeat.
        w.next.set('GET /id', [says(404, 'receipt_not_found')]);
        w.next.set('POST start', [says(status, reason)]);
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect(w.chain.burns).toBe(1);
    });

    it('waits out 429, 503 and an expired draft with the same burn', async () => {
        const { receipt_id } = await w.make();
        w.next.set('POST start', [says(429, 'rate_limited'), says(503, 'burn_not_mined_yet')]);
        w.next.set('POST /id/publish', [says(410, 'draft_expired'), says(503, 'base_unavailable')]);
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
    });

    it('a receipt refused for good stays as it was, and its burn publishes the next one', async () => {
        const { receipt_id } = await w.make();
        w.next.set('POST /id/publish', [says(409, 'batch_unknown')]);
        expect(await code(w.publish(receipt_id))).toBe('REFUSED burned');
        const held = await w.store.load(receipt_id);
        expect([held?.fixed, held?.burn_free, held?.signed !== undefined]).toEqual([true, true, true]);
        expect(await code(w.publish(receipt_id))).toBe('REFUSED burned');
        const second = await adoptFreeBurn(await w.make(), w.app);
        expect(second.burn).toEqual(held?.burn);
        expect(second.fixed).toBeUndefined();
        expect((await w.store.load(receipt_id))?.burn).toBeUndefined();
        expect(await code(w.publish(second.receipt_id))).toBe('published');
        expect(w.chain.burns).toBe(1);
        // The approval names a burn only when it makes one.
        expect(w.chain.said).toEqual([FIVE, null]);
    });
});

describe('one receipt, one burn', () => {
    it('a crash right after the burn was sent is taken up with the same burn', async () => {
        const { receipt_id } = await w.make();
        w.chain.onSend = () => { throw new Error('app closed'); };
        expect(await code(w.publish(receipt_id))).toBe('BURN_NOT_FINISHED');
        expect((await w.store.load(receipt_id))?.burn).toBeUndefined();
        w.chain.onSend = () => undefined;
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect([w.chain.burns, w.chain.byOperation.size]).toEqual([1, 1]);
        // Control: without the saved hash and operation, the same steps burn twice.
        const u = await world();
        const again = await u.make();
        const send = (n: number) => u.chain.approve((x) => x.burn('5', `fresh-${n}`, async () => undefined), FIVE);
        await send(1);
        await send(2);
        expect(u.chain.burns).toBe(2);
        expect(again.receipt_id).not.toBe(receipt_id);
    });

    it('a lost publish reply is answered by the receipt already there, with no approval and no burn', async () => {
        const { receipt_id } = await w.make();
        w.setLose(/publish$/);
        expect(await code(w.publish(receipt_id))).toBe('RELAY_UNREACHABLE burned');
        w.setLose(null);
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
    });

    it('a signature already made is sent again without asking', async () => {
        const { receipt_id } = await w.make();
        w.setLose(/POST start$/);
        expect(await code(w.publish(receipt_id))).toBe('RELAY_UNREACHABLE burned');
        w.setLose(null);
        await w.publish(receipt_id);
        expect(w.chain.prompts).toBe(1);
    });

    it('RED: once its burn is made, the person can\'t change the receipt', async () => {
        const { receipt_id } = await w.make();
        w.setLose(/publish$/);
        expect(await code(w.publish(receipt_id))).toBe('RELAY_UNREACHABLE burned');
        const held = await w.store.load(receipt_id);
        if (held === null) throw new Error('gone');
        expect(held.fixed).toBe(true);
        expect(() => setNames(held, { title: 'New title' })).toThrow('receipt_fixed');
        expect(() => setHidden(held, 1, true)).toThrow('receipt_fixed');
        // Changed anyway, it is still the receipt this wallet published with this burn.
        const { signed: _signed, ...changed } = held;
        w.setLose(null);
        await w.store.save({ ...changed, names: { title: 'New title' } }, true);
        expect(await code(w.publish(receipt_id))).toBe('published');
        // Control: one published under this number by another wallet is not.
        const row = w.fake.store.get(`work_receipts_v1/${receipt_id}`) as { receipt_json: string };
        const theirs = { ...JSON.parse(row.receipt_json) as { issuer: object }, issuer: { kind: 'person', address: `0x${'9'.repeat(40)}` } };
        w.fake.store.set(`work_receipts_v1/${receipt_id}`, { ...row, receipt_json: JSON.stringify(theirs), digest: receiptDigestOf(theirs as never) });
        await w.store.save(changed, true);
        expect(await code(w.publish(receipt_id))).toBe('ID_TAKEN burned');
    });

    it('two taps at once are one try', async () => {
        const { receipt_id } = await w.make();
        await Promise.all([w.publish(receipt_id), w.publish(receipt_id)]);
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
    });

    it('a burn that reverted burned nothing, so the next try makes a new one', async () => {
        const { receipt_id } = await w.make();
        w.chain.lands = 'reverted';
        expect(await code(w.publish(receipt_id))).toBe('BURN_REVERTED');
        w.chain.lands = 'mined';
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect([w.chain.burns, w.chain.byOperation.size]).toEqual([1, 2]);
        expect(w.chain.said).toEqual([FIVE, FIVE]);
    });

    it('a burn that is not mined yet waits and is never replaced', async () => {
        const { receipt_id } = await w.make();
        w.chain.lands = 'pending';
        expect(await code(w.publish(receipt_id))).toBe('BURN_WAITING burned');
        expect(await code(w.publish(receipt_id))).toBe('BURN_WAITING burned');
        expect(w.chain.byOperation.size).toBe(1);
        for (const hash of w.chain.mined.keys()) w.chain.mined.set(hash, 'mined');
        expect(await code(w.publish(receipt_id))).toBe('published');
    });

    it('a burn whose place another transaction took is signed again once', async () => {
        const { receipt_id } = await w.make();
        w.chain.conflictOnce = true;
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect([...w.chain.byOperation.keys()]).toEqual([`receipt-burn-${receipt_id}-1`]);
    });
});

describe('a burn belongs to its receipt', () => {
    it('RED: no other product takes a receipt\'s burn, and a receipt takes no other product\'s', async () => {
        const { receipt_id } = await w.make();
        const other = vi.fn(async () => ({ txHash: `0x${'e'.repeat(64)}`, amountAtomic: FIVE.toString() }));
        await obtainBroadcastBurn({ address: ADDRESS, amountPvt: '5', amountAtomic: FIVE.toString() }, { burn: other, storage: w.storage });
        w.setLose(/POST start$/);
        await code(w.publish(receipt_id));
        const [mine] = await listPurposedBurns(ADDRESS, w.storage);
        expect(mine).toMatchObject({ purpose: receiptPurpose(receipt_id), txHash: [...w.chain.mined.keys()][0] });
        // Same amount, both ways: each finds only its own.
        expect((await findPendingBurn(ADDRESS, FIVE.toString(), w.storage))?.txHash).toBe(`0x${'e'.repeat(64)}`);
        expect((await listPendingBurns(ADDRESS, w.storage)).map((b) => b.txHash)).not.toContain(mine.txHash);
        await obtainBroadcastBurn({ address: ADDRESS, amountPvt: '5', amountAtomic: FIVE.toString() }, { burn: other, storage: w.storage });
        expect(other).toHaveBeenCalledTimes(1);
        // Control: another receipt does not take it either while its own receipt can still use it.
        const second = await w.make();
        expect((await adoptFreeBurn(second, w.app)).burn).toBeUndefined();
    });

    it('a burn whose receipt has nothing left to show publishes the next one', async () => {
        w = await world({ project: REPO }, { verified: false });
        const first = await w.make();
        expect(await code(w.publish(first.receipt_id))).toBe('NOTHING_LEFT burned');
        expect((await w.store.load(first.receipt_id))?.burn_free).toBe(true);
        const next = await adoptFreeBurn(await w.make({ project: undefined, toMs: START + 200_000 }), w.app);
        expect(next.burn).toBeDefined();
        expect(await code(w.publish(next.receipt_id))).toBe('published');
        expect(w.chain.burns).toBe(1);
        expect(await listPurposedBurns(ADDRESS, w.storage)).toEqual([]);
    });

    it('acts the relay can\'t vouch for are taken off, shown to the person, and need no second burn', async () => {
        w = await world({}, { verified: false });
        const { receipt_id } = await w.make();
        expect(await code(w.publish(receipt_id))).toBe('RECEIPT_CHANGED burned');
        const changed = await w.store.load(receipt_id);
        expect(changed?.lines.map((l, i) => lineOf(l, i + 1, changed.acts).witness)).toEqual(['device', 'recorder']);
        expect(changed?.left_out).toContainEqual({ reason: 'relay_did_not_confirm', count: 1 });
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect([w.chain.prompts, w.chain.burns]).toEqual([2, 1]);
        expect(w.chain.said).toEqual([FIVE, null]);
    });

    it('RED: a burn that already published another receipt is dropped, never sent as this one\'s', async () => {
        const first = await w.make();
        await w.publish(first.receipt_id);
        const spent = (await w.store.load(first.receipt_id))?.burn;
        const second = await w.make();
        await w.store.save({ ...second, burn: spent });
        expect(await code(w.publish(second.receipt_id))).toBe('BURN_USED');
        expect((await w.store.load(second.receipt_id))?.burn).toBeUndefined();
        expect(await code(w.publish(second.receipt_id))).toBe('published');
        expect(w.chain.burns).toBe(2);
    });
});

/** Everything here loses the reply to a burn: its hash is saved, and the draft was never told. */
async function burnedUnheard(u = w): Promise<string> {
    const { receipt_id } = await u.make();
    u.chain.onSend = () => { throw new Error('network request failed'); };
    expect(await code(u.publish(receipt_id))).toBe('BURN_NOT_FINISHED');
    u.chain.onSend = () => undefined;
    expect((await u.store.load(receipt_id))?.burn).toBeUndefined();
    return receipt_id;
}
/** Signed and never heard of by the relay. */
async function signedUnsent(): Promise<string> {
    const { receipt_id } = await w.make();
    const { relay } = w.app;
    expect(await code(w.publish(receipt_id, { relay: async (m, s, b, t) => { if (m === 'POST' && s === '') throw new Error('offline'); return relay(m, s, b, t); } })))
        .toBe('RELAY_UNREACHABLE burned');
    return receipt_id;
}
const EMPTY = { pvt: 0n, eth: 10n ** 15n, gas: 1n };
const SIX = 6n * 10n ** 18n;

describe('a burn whose reply was lost', () => {
    it('is on the draft when it opens: no funds are asked for, and finishing makes no second burn', async () => {
        const id = await burnedUnheard();
        const opened = await openDraft(id, w.app);
        if (opened === null) throw new Error('gone');
        expect(opened.burn).toEqual({ tx_hash: [...w.chain.mined.keys()][0], amount_atomic: FIVE.toString() });
        expect(burnPlan(opened, FIVE, EMPTY, false)).toEqual({ burned: true, amount: FIVE, short: null });
        expect((await w.store.load(id))?.burn).toEqual(opened.burn);
        expect(await code(w.publish(id, { funds: async () => EMPTY }))).toBe('published');
        expect(w.chain.burns).toBe(1);
        expect(w.chain.said).toEqual([FIVE, null]);
        // Control: a draft with no burn asks for the PVT.
        expect(burnPlan(await w.make(), FIVE, EMPTY, false)).toEqual({ burned: false, amount: FIVE, short: 'NOT_ENOUGH_PVT' });
    });

    it('a burn that took another\'s place is the one that counts, also when the draft names the old one', async () => {
        const id = await burnedUnheard();
        const held = await w.store.load(id);
        if (held === null) throw new Error('gone');
        await w.store.save({ ...held, burn: { tx_hash: `0x${'d'.repeat(64)}`, amount_atomic: FIVE.toString() }, fixed: true });
        expect(await code(w.publish(id, { funds: async () => EMPTY }))).toBe('published');
        expect(w.chain.burns).toBe(1);
    });
});

describe('a draft that is publishing', () => {
    it('is followed by a screen that opens it again', async () => {
        const { receipt_id } = await w.make();
        expect([publishStageOf(receipt_id), watchPublish(receipt_id)]).toEqual([null, null]);
        let let_go: () => void = () => undefined;
        const approve: PublishDeps['approve'] = async (run, burning) => {
            await new Promise<void>((r) => { let_go = r; });
            return w.app.approve(run, burning);
        };
        const first = w.publish(receipt_id, { approve });
        await vi.waitFor(() => { let_go(); expect(publishStageOf(receipt_id)).not.toBeNull(); });
        const seen: string[] = [];
        const again = watchPublish(receipt_id, (s) => { seen.push(s); });
        expect(again).toBe(first);
        await vi.waitFor(() => { let_go(); expect(seen).toContain('burning'); });
        expect((await again)?.state.published).toBeDefined();
        expect(seen).toEqual(['checking', 'burning', 'waiting', 'publishing']);
        expect(publishStageOf(receipt_id)).toBeNull();
        expect(w.chain.burns).toBe(1);
    });

    it.each(['before', 'during'] as const)('RED: a line hidden %s the approval stops it, and the receipt that follows hides it', async (when) => {
        const { receipt_id } = await w.make();
        const hide = async (): Promise<void> => {
            const held = await w.store.load(receipt_id);
            if (held !== null) await w.store.save(setHidden(held, 3, true));
        };
        const over: Partial<PublishDeps> = when === 'before' ? { funds: async (n) => { await hide(); return w.app.funds(n); } }
            : { approve: async (run, burning) => { await hide(); return w.app.approve(run, burning); } };
        expect(await code(w.publish(receipt_id, over))).toBe('DRAFT_CHANGED');
        expect([w.chain.prompts, w.chain.burns]).toEqual([when === 'before' ? 0 : 1, 0]);
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect((await w.evidence(receipt_id)).receipt.hidden.map((h) => h.n)).toEqual([3]);
        expect(w.chain.burns).toBe(1);
    });
});

describe('two browser tabs', () => {
    afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });
    /** Another tab: the same storage and the same browser locks, and none of this page's memory. */
    async function otherTab(): Promise<typeof import('../receiptPublish')> {
        vi.resetModules();
        return import('../receiptPublish');
    }

    it('publish once, with one approval, and both end with the link', async () => {
        const queues = new Map<string, Promise<unknown>>();
        const asked: string[] = [];
        vi.stubGlobal('navigator', { locks: { request: (name: string, _o: unknown, run: () => Promise<unknown>) => {
            asked.push(name);
            const turn = (queues.get(name) ?? Promise.resolve()).then(run, run);
            queues.set(name, turn.catch(() => undefined));
            return turn;
        } } });
        const { receipt_id, link_key } = await w.make();
        const tab = await otherTab();
        const both = await Promise.all([w.publish(receipt_id), tab.publishReceipt(receipt_id, w.app)]);
        expect(both.map((r) => r.link)).toEqual(Array(2).fill(`https://provian.ai/receipt?id=${receipt_id}#k=${link_key}`));
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
        expect(asked.filter((n) => n === `provian-receipt:${receipt_id}`)).toHaveLength(2);
        expect((await w.store.load(receipt_id))?.burn_free).toBeUndefined();
    });

    it('RED: a copy this tab signed itself never costs the link of the one another tab published', async () => {
        const { receipt_id } = await w.make();
        const { state } = await w.publish(receipt_id);
        const { published: _published, ...rest } = state;
        const mine = sealDraft(setHidden({ ...rest, fixed: undefined }, 3, true));
        const burn_tx = state.burn?.tx_hash ?? '';
        const signed = { receipt: mine, burn_tx, signature: await owner.signMessage(receiptSigningText(mine, burn_tx)) };
        await w.store.save({ ...rest, lines: setHidden({ ...rest, fixed: undefined }, 3, true).lines, signed }, true);
        const again = await w.publish(receipt_id);
        expect(again.state.published?.digest).toBe(state.published?.digest);
        expect(again.state.burn_free).toBeUndefined();
        // The draft shows what the client sees.
        expect(hiddenCount(again.state)).toBe(0);
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
    });

    it('a burn the published receipt did not use is kept for the next one', async () => {
        const { receipt_id } = await w.make();
        const { state } = await w.publish(receipt_id);
        const { published: _published, signed: _signed, ...rest } = state;
        // A second burn made for the same receipt, and the first one spent on it.
        const hash = `0x${'c'.repeat(64)}`;
        w.chain.mined.set(hash, 'mined');
        await obtainPurposedBurn(
            { address: ADDRESS, purpose: receiptPurpose(receipt_id), operationBase: 'x', amountPvt: '5', amountAtomic: FIVE.toString() },
            { burn: async () => ({ txHash: hash, amountAtomic: FIVE.toString() }), outcome: w.chain.outcome, storage: w.storage },
        );
        await w.store.save({ ...rest, burn: { tx_hash: hash, amount_atomic: FIVE.toString() } }, true);
        expect(await code(w.publish(receipt_id))).toBe('published');
        expect((await openDraft((await w.make()).receipt_id, w.app))?.burn?.tx_hash).toBe(hash);
    });
});

describe('a burn Base dropped', () => {
    it('after signing is sent again as it was, with an approval that says so', async () => {
        const id = await signedUnsent();
        const before = (await w.store.load(id))?.signed;
        w.chain.mined.clear();
        expect(await code(w.publish(id))).toBe('published');
        expect([w.chain.burns, w.chain.byOperation.size]).toEqual([1, 1]);
        expect(w.chain.said).toEqual([FIVE, FIVE]);
        expect((await w.store.load(id))?.signed).toEqual(before);
    });

    it('and that can never land is replaced, and the receipt is signed for the new one', async () => {
        const id = await signedUnsent();
        const old = (await w.store.load(id))?.burn?.tx_hash;
        w.chain.mined.clear();
        w.chain.conflictOnce = true;
        expect(await code(w.publish(id))).toBe('published');
        const { burn } = await w.evidence(id);
        expect(burn.tx_hash).not.toBe(old);
        expect([...w.chain.mined.keys()]).toEqual([burn.tx_hash]);
        expect((await w.store.load(id))?.signed?.burn_tx).toBe(burn.tx_hash);
    });

    it.each([
        ['an account the relay does not have', { accountId: async () => null }, 'ACCOUNT_NOT_READY burned'],
        ['too little PVT', { funds: async () => EMPTY }, 'NOT_ENOUGH_PVT burned'],
        ['no ETH', { funds: async () => ({ pvt: FIVE, eth: 0n, gas: 1n }) }, 'NEEDS_ETH burned'],
    ] as [string, Partial<PublishDeps>, string][])('RED: is not made again with %s', async (_name, over, expected) => {
        const id = await signedUnsent();
        w.chain.mined.clear();
        expect(await code(w.publish(id, over))).toBe(expected);
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 0]);
    });

    it('RED: is never sent again below the minimum of today; its replacement burns what the person was shown', async () => {
        const id = await signedUnsent();
        w.chain.mined.clear();
        w.setLeast(SIX);
        expect(await code(w.publish(id))).toBe('FLOOR_CHANGED burned');
        const held = await w.store.load(id);
        if (held === null) throw new Error('gone');
        expect(burnPlan(held, SIX, { ...EMPTY, pvt: FIVE }, true)).toEqual({ burned: false, amount: SIX, short: 'NOT_ENOUGH_PVT' });
        // The old one could still land, so neither it nor a new one is sent.
        expect(await code(w.publish(id, { shownFloorAtomic: SIX }))).toBe('BURN_NOT_FINISHED burned');
        expect(w.chain.mined.size).toBe(0);
        w.chain.conflictOnce = true;
        expect(await code(w.publish(id, { shownFloorAtomic: SIX }))).toBe('published');
        expect((await w.evidence(id)).burn.amount_atomic).toBe(SIX.toString());
        expect([w.chain.burns, w.chain.said.at(-1)]).toEqual([1, SIX]);
    });
});

describe('the burn after one that reverted', () => {
    it('RED: passes every first check at the minimum of today, under a new operation', async () => {
        w.chain.lands = 'reverted';
        const id = await burnedUnheard();
        w.chain.lands = 'mined';
        w.setLeast(SIX);
        // The person is told before anything is burned again.
        expect(await code(w.publish(id))).toBe('BURN_REVERTED');
        expect(await openDraft(id, w.app)).not.toHaveProperty('burn');
        expect(await code(w.publish(id))).toBe('FLOOR_CHANGED');
        expect(await code(w.publish(id, { shownFloorAtomic: SIX, funds: async () => EMPTY }))).toBe('NOT_ENOUGH_PVT');
        expect(await code(w.publish(id, { shownFloorAtomic: SIX, accountId: async () => null }))).toBe('ACCOUNT_NOT_READY');
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 0]);
        expect(await code(w.publish(id, { shownFloorAtomic: SIX }))).toBe('published');
        expect((await w.evidence(id)).burn.amount_atomic).toBe(SIX.toString());
        expect(new Set(w.chain.byOperation.keys()).size).toBe(2);
    });
});

describe('a wipe while a receipt publishes', () => {
    const traces = (): string => JSON.stringify([[...w.files.held], [...w.storage.held]]);
    it.each([['before the burn', 'POST /preflight', 0], ['after the burn', 'POST start', 1], ['as it is published', 'POST /id/publish', 1]] as const)(
        'RED: %s, it stops and writes nothing back', async (_name, at_, burns) => {
            const { receipt_id } = await w.make();
            const { relay } = w.app;
            const run = w.publish(receipt_id, { relay: async (m, s, b, t) => {
                const reply = await relay(m, s, b, t);
                if (w.calls.at(-1) === at_ && !w.store.closed) {
                    await w.store.clear();
                    w.storage.held.clear();
                }
                return reply;
            } });
            expect(await code(run)).not.toBe('published');
            expect(traces()).toBe('[[],[]]');
            expect(w.calls.at(-1)).toBe(at_);
            expect(w.chain.burns).toBe(burns);
        });
});

describe('a burn saved for the next receipt', () => {
    /** A receipt refused for good, so its burn is free. */
    async function freeBurn(): Promise<string> {
        const { receipt_id } = await w.make();
        w.next.set('POST /id/publish', [{ status: 409, body: { error: 'batch_unknown' }, retryAfterMs: null }]);
        expect(await code(w.publish(receipt_id))).toBe('REFUSED burned');
        return (await w.store.load(receipt_id))?.burn?.tx_hash ?? '';
    }

    it('goes to a draft that was already there, when it opens', async () => {
        const waiting = await w.make();
        const burn = await freeBurn();
        expect((await openDraft(waiting.receipt_id, w.app))?.burn?.tx_hash).toBe(burn);
        // Control: a receipt that is closed, or another wallet's, takes none.
        const next = await w.make();
        const other = { ...next, issuer: { kind: 'person' as const, address: `0x${'9'.repeat(40)}` } };
        expect(await adoptFreeBurn(other, w.app)).toBe(other);
    });

    it('and is looked for again before a first burn', async () => {
        const waiting = await w.make();
        await openDraft(waiting.receipt_id, w.app);
        await freeBurn();
        expect(await code(w.publish(waiting.receipt_id, { funds: async () => EMPTY }))).toBe('published');
        expect([w.chain.burns, w.chain.said.at(-1)]).toEqual([1, null]);
    });

    it('RED: also after a burn of this draft\'s own that reverted', async () => {
        w.chain.lands = 'reverted';
        const { receipt_id } = await w.make();
        expect(await code(w.publish(receipt_id))).toBe('BURN_REVERTED');
        w.chain.lands = 'mined';
        const burn = await freeBurn();
        expect(await code(w.publish(receipt_id, { funds: async () => EMPTY }))).toBe('published');
        expect((await w.evidence(receipt_id)).burn.tx_hash).toBe(burn);
        expect(w.chain.burns).toBe(1);
    });

    it('is found past an old draft that can\'t be read, whose own burn stays with it', async () => {
        const old = `rcp_${'0'.repeat(32)}`;
        await obtainPurposedBurn(
            { address: ADDRESS, purpose: receiptPurpose(old), operationBase: 'x', amountPvt: '5', amountAtomic: FIVE.toString() },
            { burn: async () => ({ txHash: `0x${'7'.repeat(64)}`, amountAtomic: FIVE.toString() }), outcome: w.chain.outcome, storage: w.storage },
        );
        w.files.held.set(`${old}.draft`, 'AAAA.AAAA');
        const { receipt_id } = await w.make();
        expect((await openDraft(receipt_id, w.app))?.burn).toBeUndefined();
        const burn = await freeBurn();
        expect((await openDraft(receipt_id, w.app))?.burn?.tx_hash).toBe(burn);
        expect(await code(w.publish((await w.make()).receipt_id))).toBe('published');
    });

    it('RED: a draft that fails its own check with it can still be changed, and says why', async () => {
        const waiting = await w.make();
        await freeBurn();
        const held = await openDraft(waiting.receipt_id, w.app);
        if (held === null) throw new Error('gone');
        const act = held.lines[2].kind === 'measure' ? held.lines[1] : held.lines[2];
        if (act.kind !== 'work') throw new Error('not a work line');
        await w.store.save({ ...held, acts: held.acts.map((a, i) => (i === act.acts[0] ? { ...a, act: { ...a.act, timestamp: a.act.timestamp + 1 } } : a)) });
        expect(await code(w.publish(waiting.receipt_id))).toBe('WOULD_NOT_VERIFY burned');
        const after = await w.store.load(waiting.receipt_id);
        expect([after?.burn_free, after?.fixed, after?.burn]).toEqual([undefined, undefined, held.burn]);
        if (after === null) throw new Error('gone');
        await w.store.save(setHidden(after, after.lines.indexOf(after.lines.find((l) => l.kind === 'work' && l.salt === act.salt) ?? after.lines[0]) + 1, true));
        expect(await code(w.publish(waiting.receipt_id))).toBe('published');
        expect(w.chain.burns).toBe(1);
    });
});

describe('deleting a draft', () => {
    const asker = { app: 'Example', host: 'work.example.com', return_url: 'https://work.example.com/back', state: 'inv-7' };
    const asked = async (): Promise<ReceiptState> => {
        const next: ReceiptState = { ...await w.make(), asker };
        await w.store.save(next);
        return next;
    };
    const discard = (shown: ReceiptState, over: Partial<PublishDeps> = {}) => discardReceipt(shown, { ...w.app, ...over, store: w.store });
    const kept = async (s: ReceiptState): Promise<ReceiptState> => await w.store.load(s.receipt_id) as ReceiptState;
    const offline = { relay: async (): Promise<Reply> => { throw new Error('offline'); } };
    /** Signed and uploaded, with the publish call still on its way: `lands` is Provian getting it. */
    const signedOnly = async (): Promise<{ shown: ReceiptState; lands: () => Promise<Reply> }> => {
        const s = await asked();
        let late: (() => Promise<Reply>) | null = null;
        const slow: PublishDeps['relay'] = async (method, suffix, body, token) => {
            if (!suffix.endsWith('/publish')) return w.app.relay(method, suffix, body, token);
            late = () => w.app.relay(method, suffix, body, token);
            throw new Error('timeout');
        };
        expect(await code(w.publish(s.receipt_id, { relay: slow }))).toBe('RELAY_UNREACHABLE burned');
        return { shown: await kept(s), lands: () => (late as unknown as () => Promise<Reply>)() };
    };
    const deletedTooSoon = async (): Promise<{ s: ReceiptState; burn: string; lands: () => Promise<Reply> }> => {
        const { shown, lands } = await signedOnly();
        expect(await discard(shown)).toEqual({ kind: 'removed' });
        return { s: shown, burn: shown.burn?.tx_hash ?? '', lands };
    };

    it.each([['another app asked for', true], ['nobody asked for', false]])('RED: a receipt %s, published although the reply was lost, is finished and not deleted', async (_what, from) => {
        const s = from ? await asked() : await w.make();
        w.setLose(/publish$/);
        expect(await code(w.publish(s.receipt_id))).toBe('RELAY_UNREACHABLE burned');
        w.setLose(null);
        const shown = await kept(s);
        expect(shown.published).toBeUndefined(); // nothing here knows it is out
        const done = await discard(shown);
        expect(done).toMatchObject({ kind: 'published', state: { receipt_id: s.receipt_id, link_key: s.link_key, published: { status: 'confirming' } } });
        expect((await kept(s)).published).toBeDefined();
        if (from) expect(await w.store.findAsked(ADDRESS, asker)).toEqual({ receiptId: s.receipt_id, published: true });
        // The burn is spent, so no later draft takes it up and fails with it.
        expect(await listPurposedBurns(ADDRESS, w.storage)).toEqual([]);
        expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
    });

    it('RED: without an answer from Provian nothing is deleted', async () => {
        const s = await asked();
        w.setLose(/publish$/);
        await code(w.publish(s.receipt_id));
        const shown = await kept(s);
        expect(await code(discard(shown, offline))).toBe('RELAY_UNREACHABLE burned');
        expect(await kept(s)).toEqual(shown);
        // Control: a draft with no burn was never sent, so it goes without asking.
        const fresh = await w.make();
        expect(await discard(fresh, offline)).toEqual({ kind: 'removed' });
        expect(await w.store.load(fresh.receipt_id)).toBeNull();
    });

    it('RED: a signed one that lands after it was deleted is still found, with its link key', async () => {
        const { s, lands, burn } = await deletedTooSoon();
        expect(await w.store.load(s.receipt_id)).toBeNull();
        const [left] = await w.store.deleted(ADDRESS);
        expect(left).toEqual({ receipt_id: s.receipt_id, address: ADDRESS.toLowerCase(), link_key: s.link_key, asker, deleted_at_ms: NOW, burn_tx: burn });
        expect(await deletedButPublished(left, w.app.relay)).toBeNull();
        await lands();
        expect(await deletedButPublished(left, w.app.relay)).toMatchObject({ status: 'confirming' });
        await expect(deletedButPublished(left, offline.relay)).rejects.toThrow();
        await expect(deletedButPublished(left, async () => ({ status: 503, body: {}, retryAfterMs: null }))).rejects.toThrow('RELAY_UNREACHABLE');
        expect((await lookAtDeleted(asker, w.app)).published).toMatchObject({ receipt_id: s.receipt_id, link_key: s.link_key, asker });
        // Another request, or another wallet, has none.
        expect(await lookAtDeleted({ ...asker, state: 'inv-8' }, w.app)).toEqual({ published: null, open: [] });
        expect(await w.store.deleted(`0x${'cd'.repeat(20)}`)).toEqual([]);
    });

    it('RED: its record goes once no request can still publish it, and stays while one can', async () => {
        await deletedTooSoon();
        const at = (ms: number) => lookAtDeleted(asker, { ...w.app, now: () => NOW + ms });
        expect((await at(3_599_999)).open).toHaveLength(1);
        await expect(lookAtDeleted(asker, { ...w.app, ...offline, now: () => NOW + 9_000_000 })).rejects.toThrow(); // no answer settles nothing
        expect(await w.store.deleted(ADDRESS)).toHaveLength(1);
        expect(await at(3_600_000)).toEqual({ published: null, open: [] });
        expect(await w.store.deleted(ADDRESS)).toEqual([]);
        // Control: one that was published is given back however late the person asks.
        w = await world();
        const again = await deletedTooSoon();
        await again.lands();
        expect((await at(90 * 86_400_000)).published).toMatchObject({ receipt_id: again.s.receipt_id });
    });

    it('keeps no record of one Provian refused for good, which nothing can publish', async () => {
        const { shown } = await signedOnly();
        await w.store.save({ ...shown, burn_free: true });
        expect(await discard(await kept(shown))).toEqual({ kind: 'removed' });
        expect(await w.store.deleted(ADDRESS)).toEqual([]);
    });

    it('RED: waits for a publish that is running, and then there is nothing to delete', async () => {
        const s = await asked();
        let deleted: ReturnType<typeof discard> | null = null;
        w.chain.onSend = () => { deleted ??= discard(s); }; // the other tab, as the burn goes out
        expect(await code(w.publish(s.receipt_id))).toBe('published');
        expect(await deleted).toMatchObject({ kind: 'published' });
        expect((await kept(s)).published).toBeDefined();
    });

    it('RED: a burn made since the person looked stops it', async () => {
        const s = await asked();
        w.setLose(/POST start$/);
        await code(w.publish(s.receipt_id));
        w.setLose(null);
        expect(await discard(s)).toEqual({ kind: 'changed' });
        expect(await kept(s)).not.toBeNull();
        // Control: shown with its burn, and Provian without it, it goes, and the burn stays for the next one.
        expect(await discard(await kept(s))).toEqual({ kind: 'removed' });
        expect((await openDraft((await w.make()).receipt_id, w.app))?.burn).toBeDefined();
        expect(w.chain.burns).toBe(1);
    });

    describe('and asking for the same receipt again', () => {
        it('RED: when the first was published after all, the second stops and burns nothing', async () => {
            const { burn, lands } = await deletedTooSoon();
            const two = await asked();
            expect((await openDraft(two.receipt_id, w.app))?.burn?.tx_hash).toBe(burn); // the first one's burn
            expect((await lands()).status).toBe(200);
            for (let tap = 0; tap < 3; tap += 1) expect(await code(w.publish(two.receipt_id))).toBe('ASKED_ALREADY burned');
            expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
        });

        it('RED: when it lands while the second is being sent, no new burn is asked for, then or later', async () => {
            const { lands } = await deletedTooSoon();
            const two = await asked();
            let landed = false;
            const relay: PublishDeps['relay'] = async (method, suffix, body, token) => {
                if (suffix.endsWith('/publish') && !landed) {
                    landed = true;
                    await lands();
                }
                return w.app.relay(method, suffix, body, token);
            };
            expect(await code(w.publish(two.receipt_id, { relay }))).toBe('ASKED_ALREADY');
            expect(await code(w.publish(two.receipt_id))).toBe('ASKED_ALREADY');
            // One approval for each signature, and the one burn.
            expect([w.chain.said, w.chain.burns]).toEqual([[FIVE, null], 1]);
        });

        it('RED: when it lands while the person approves a new burn, that burn is not made', async () => {
            const { burn, lands } = await deletedTooSoon();
            const other = await w.make(); // the first one's burn is no longer there for the second
            await openDraft(other.receipt_id, w.app);
            const two = await asked();
            w.chain.mined.delete(burn); // Base has lost sight of it
            const approve: PublishDeps['approve'] = async (run, burning) => {
                w.chain.mined.set(burn, 'mined');
                expect((await lands()).status).toBe(200);
                return w.chain.approve(run, burning);
            };
            expect(await code(w.publish(two.receipt_id, { approve }))).toBe('ASKED_ALREADY');
            expect(w.chain.burns).toBe(1);
        });

        it('RED: while it may still land with a burn of its own, a second burn is not made', async () => {
            const { burn } = await deletedTooSoon();
            const other = await w.make(); // another receipt takes that burn up
            expect((await openDraft(other.receipt_id, w.app))?.burn?.tx_hash).toBe(burn);
            const two = await asked();
            expect(await code(w.publish(two.receipt_id))).toBe('ASKED_PENDING');
            expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
            // Control: an hour later it never came, so this one burns and is published.
            expect(await code(w.publish(two.receipt_id, { now: () => NOW + 3_600_000 }))).toBe('published');
            expect(w.chain.burns).toBe(2);
        });

        it('RED: without an answer about the first, nothing is burned or given up', async () => {
            const { s, burn } = await deletedTooSoon();
            const two = await asked();
            const relay: PublishDeps['relay'] = async (method, suffix, body, token) => {
                if (method === 'GET' && suffix.includes(s.receipt_id)) throw new Error('offline');
                return w.app.relay(method, suffix, body, token);
            };
            expect(await code(w.publish(two.receipt_id, { relay }))).toBe('RELAY_UNREACHABLE burned');
            expect((await kept(two)).burn?.tx_hash).toBe(burn);
            expect([w.chain.prompts, w.chain.burns]).toEqual([1, 1]);
        });

        it.each(['BURN_USED', 'BURN_TOO_SMALL'])('RED: a different receipt that took its burn and was refused does not make the app forget it: %s', async (refused) => {
            const { s, burn, lands } = await deletedTooSoon();
            const other = await w.make();
            expect((await openDraft(other.receipt_id, w.app))?.burn?.tx_hash).toBe(burn);
            expect((await lands()).status).toBe(200);
            if (refused === 'BURN_TOO_SMALL') w.next.set('POST start', [{ status: 400, body: { error: 'burn_below_minimum' }, retryAfterMs: null }]);
            expect(await code(w.publish(other.receipt_id))).toBe(refused);
            // What opening the link again, and saying no to it, both go by.
            expect((await lookAtDeleted(asker, w.app)).published?.receipt_id).toBe(s.receipt_id);
            expect(await code(w.publish((await asked()).receipt_id))).toBe('ASKED_ALREADY');
            expect(w.chain.burns).toBe(1);
        });

        it('a different receipt whose burn failed settles it, because that burn published nothing', async () => {
            const { burn } = await deletedTooSoon();
            const other = await w.make();
            await openDraft(other.receipt_id, w.app);
            w.chain.mined.set(burn, 'reverted');
            expect(await code(w.publish(other.receipt_id))).toBe('BURN_REVERTED');
            expect(await w.store.deleted(ADDRESS)).toEqual([]);
        });

        it('RED: a deletion cut off halfway leaves the draft listed with its burn, and can be done again', async () => {
            const { shown } = await signedOnly();
            const { remove } = w.files;
            w.files.remove = async (name) => { if (name.endsWith('.draft')) throw new Error('crash'); await remove(name); };
            await expect(discard(shown)).rejects.toThrow('crash');
            w.files.remove = remove;
            expect((await w.store.list(ADDRESS)).map((r) => [r.receipt_id, r.burned])).toEqual([[shown.receipt_id, true]]);
            expect(await w.store.findAsked(ADDRESS, asker)).toEqual({ receiptId: shown.receipt_id, published: false });
            expect(await discard(shown)).toEqual({ kind: 'removed' });
            expect(await w.store.list(ADDRESS)).toEqual([]);
            const two = await asked();
            expect(await code(w.publish(two.receipt_id))).toBe('published');
            expect(w.chain.burns).toBe(1);
        });

        it('control: one that never landed gives its burn to the second, whose receipt settles it', async () => {
            const { lands } = await deletedTooSoon();
            const two = await asked();
            expect(await code(w.publish(two.receipt_id))).toBe('published');
            expect(w.chain.burns).toBe(1);
            expect(await w.store.deleted(ADDRESS)).toEqual([]);
            expect((await lands()).body.error).toBe('burn_already_used');
        });
    });
});
