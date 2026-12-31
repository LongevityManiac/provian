/**
 * Publishing from the app against the relay's own code: the draft goes in through the three routes'
 * functions and the evidence that comes out passes the SDK's published verifier. Then the ways a burn
 * can go wrong: a crash, a lost reply, a revert, another product's burn, an empty wallet.
 */
import { createHash, generateKeyPairSync } from 'node:crypto';
import { resolve } from 'node:path';
import { Wallet } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The relay's packages are not installed for the app's tests. Its receipt code runs over the relay's
// own in-memory Firestore; only the store's encryption and the packages it opens are left out.
vi.mock('firebase-admin/firestore', () => ({ Timestamp: { fromMillis: (ms: number) => ({ toMillis: () => ms }) }, FieldValue: { delete: () => null } }));
vi.mock('../../../../provian-backend/src/core/provenance/private-store', () => ({}));
vi.mock('../../../../provian-backend/src/core/presentation/burn-finality', () => ({}));
vi.mock('../../../../provian-backend/src/core/observability/ops-counters', () => ({}));
vi.mock('../../../../provian-backend/src/core/meter/meter-store', () => ({ METER_ACT_KEYS_COLLECTION: 'meter_act_keys_v1', METER_BATCHES_COLLECTION: 'meter_batches_v1' }));

import { ChainNonceError } from '../../security/chainNonce';
import { receiptAnswerAad, receiptEmailCommitmentOf, verifyReceiptEvidence, type ReceiptCrypto, type ReceiptEvidence } from '../../meter/receipt-wire';
import { findPendingBurn, listPendingBurns, listPurposedBurns, obtainBroadcastBurn } from '../../presentation/pendingBurns';
import { draftReceipt, lineOf, sealReceiptText, setHidden, setNames, type DraftRequest, type ReceiptState } from '../receiptBuild';
import {
    adoptFreeBurn, publishReceipt, readReceipt, receiptParts, receiptPurpose, ReceiptPublishError, RECEIPT_MIN_BURN_ATOMIC,
    type PublishDeps, type Reply,
} from '../receiptPublish';
import { NOW, person, relayRow, REPO, START, USER, WINDOW, type Person } from './receiptTestkit';

type Row = Record<string, unknown>;
interface RelayDeps {
    readonly db: unknown; readonly env: NodeJS.ProcessEnv; readonly now: () => number; readonly readAnchorRoot: () => Promise<null>;
    readonly recordBurn: (deps: unknown, p: { walletId: string; amountAtomic: string; txHash: string }) => Promise<Row>;
}
interface RelayReceipts {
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
    return { getItem: async (k: string) => held.get(k) ?? null, setItem: async (k: string, v: string) => { held.set(k, v); } };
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
    const calls: string[] = [];
    /** The route's own error shape, around the relay's own functions. A reply can be lost after the work is done. */
    let lose: RegExp | null = null;
    let least = FIVE.toString();
    /** Replies the relay gives instead of doing the work, by call. */
    const next = new Map<string, Reply[]>();
    const relay: PublishDeps['relay'] = async (method, suffix, sent, token = ''): Promise<Reply> => {
        const body = sent === undefined ? undefined : JSON.parse(JSON.stringify(sent)) as unknown;
        const id = /^\/(rcp_[0-9a-f]{32})/.exec(suffix)?.[1] ?? '';
        const what = `${method} ${suffix === '' ? 'start' : suffix.replace(id, 'id')}`;
        calls.push(what);
        const answer = async (): Promise<Reply> => {
            try {
                if (method === 'GET') {
                    const row = await readPublished(deps.db, id);
                    return { status: 200, retryAfterMs: null, body: { status: row.status, digest: row.digest, published_at_ms: row.published_at_ms, receipt: JSON.parse(row.receipt_json), answers } };
                }
                if (suffix === '/preflight') {
                    // The relay's own check of the account, as its route answers it.
                    const { issuer, actor_id } = body as { issuer: { address: string }; actor_id: string };
                    const row = [...fake.store].find(([k, v]) => k.startsWith('wallets/') && String(v.address).toLowerCase() === issuer.address)?.[1];
                    if (row === undefined) return { status: 403, body: { error: 'issuer_not_found' }, retryAfterMs: null };
                    if (row.user_id !== actor_id) return { status: 403, body: { error: 'act_of_another_account' }, retryAfterMs: null };
                    return { status: 200, body: { ok: true, minimum_burn_atomic: least }, retryAfterMs: null };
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
    const drafts = new Map<string, string>();
    const store = {
        load: async (id: string) => (drafts.has(id) ? JSON.parse(drafts.get(id) as string) as ReceiptState : null),
        save: async (s: ReceiptState) => { drafts.set(s.receipt_id, JSON.stringify(s)); },
    };
    const storage = memory();
    const app: PublishDeps = {
        store, address: ADDRESS, accountId: async () => USER, approve: chain.approve, burnOutcome: chain.outcome, burnStorage: storage,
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
    const evidence = async (id: string): Promise<ReceiptEvidence> => {
        let text = '';
        for await (const piece of relayCode.evidenceText(deps.db, await readPublished(deps.db, id))) text += piece;
        return JSON.parse(text) as ReceiptEvidence;
    };
    return { who, fake, chain, app, make, publish, evidence, storage, store, calls, answers, next, setLose: (v: RegExp | null) => { lose = v; }, setLeast: (v: bigint) => { least = v.toString(); } };
}
const code = (run: Promise<unknown>): Promise<string> => run.then(() => 'published', (e: unknown) => (e instanceof ReceiptPublishError ? `${e.code}${e.burned ? ' burned' : ''}` : String(e)));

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
        // Control: changed anyway, the relay's published receipt is no longer this one.
        const { signed: _signed, ...changed } = held;
        w.setLose(null);
        await w.store.save({ ...changed, names: { title: 'New title' } });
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
