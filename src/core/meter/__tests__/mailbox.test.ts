/**
 * The mailbox: PEs sealed to this person (by a linked agent, another device, the relay, or the
 * pre-meter history migration), opened with the person's message key (HKDF over the
 * mnemonic — the SAME key threads use and the app publishes), verified, filed, backed up, and only
 * THEN acknowledged.
 *
 * The boxes here are sealed by the RELAY's own sealer (`provian-backend/src/core/meter/sealed-box.ts`
 * `sealToKey`, loaded from the backend tree) and opened by the app's `openThreadMessage`, so the
 * test is a byte-compatibility check between the two implementations, plus a pinned vector.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { resolve } from 'node:path';

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
vi.mock('../../wallet/SeedManager', () => ({
    default: {
        requireBiometricSession: vi.fn(async () => {}),
        getMnemonic: vi.fn(async () => MNEMONIC),
    },
}));

import { getMessageKeyPair, openThreadMessage } from '../../commons/threadCrypto';
import { peHashOf, PE_V2_SCHEMA, sha256HexOfText, type PeV2 } from '../meter-wire';
import { MAILBOX_PAGE_SIZE, mailboxDelayAfter, METER_MAILBOX_INTERVAL_MS, METER_MAILBOX_RETRY_MS, openMailboxItem, PhoneBatcher } from '../phoneBatcher';
import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha256';
import { MemoryCloudFiles } from '../cloudFiles';
import { MemoryMeterFiles } from '../meterFiles';
import { deriveArchiveKey, PeCloudBackup } from '../peCloudBackup';
import type { PhonePeStore } from '../phonePeStore';
import { FakeRelay, openStore } from './meterTestkit';
import { cpuBudget } from '../cpuBudget';
import { drainMailboxForPhoneExport, phoneMailboxIncompleteOf } from '../phoneExport';

type Sealer = { sealToKey(pub: Uint8Array, plaintext: Uint8Array, eph?: Uint8Array): Uint8Array; toB64u(b: Uint8Array): string };
let backend: Sealer;
let kp: { secretKey: Uint8Array; publicKey: Uint8Array };

beforeAll(async () => {
    backend = (await import(resolve(__dirname, '../../../../provian-backend/src/core/meter/sealed-box.ts'))) as Sealer;
    kp = await getMessageKeyPair('test');
});

function agentPe(i: number, device = 'device_agent01'): PeV2 & { pe_hash: string } {
    const pe: PeV2 = { schema: PE_V2_SCHEMA, pe_id: `agent_pe_${i}`, device_id: device, prev_hash: 'genesis', timestamp: 1_791_000_000_000 + i, action_type: 'coding_session', attestation_depth: 'software' };
    return { ...pe, pe_hash: peHashOf(pe) };
}

function seal(text: string, pub = kp.publicKey): string {
    return backend.toB64u(backend.sealToKey(pub, new TextEncoder().encode(text)));
}

function item(id: string, pe: { pe_id: string; pe_hash?: string; device_id?: string }, box: string): Record<string, unknown> {
    return { id, to: 'human:user_1', pe_id: pe.pe_id, ...(pe.pe_hash ? { pe_hash: pe.pe_hash } : {}), box, from_device: pe.device_id ?? '', from_actor: 'agent_1', batch_hash: 'b'.repeat(64), created_at_ms: 1 };
}

describe('byte compatibility: the relay seals, the phone opens', () => {
    it('a box from the backend sealToKey opens with the app\'s message key (openThreadMessage)', () => {
        const box = seal('{"hello":"phone"}');
        expect(openThreadMessage(kp.secretKey, box)).toBe('{"hello":"phone"}');
    });

    it('pinned vector: the relay sealer reproduces these exact bytes, and the phone opens them', () => {
        const PLAINTEXT = '{"schema":"provian.pe.v2","pinned":true}';
        // Produced by provian-backend sealToKey(messageKey(MNEMONIC).publicKey, PLAINTEXT, eph = 0x07 × 32) on 2026-10-03.
        const PINNED = 'ARO-T-rq8gTH_TNY_JwAchiB0XQngSgifsZ0839_6XttElsBE6Cru9PaIRv36WsmiKv7hYbpK8SF8niQMqmojegu2tHPU8nwSEDEJX7aDD1spxhLX44m7QM';
        const resealed = backend.toB64u(backend.sealToKey(kp.publicKey, new TextEncoder().encode(PLAINTEXT), new Uint8Array(32).fill(7)));
        expect(resealed).toBe(PINNED);
        expect(openThreadMessage(kp.secretKey, PINNED)).toBe(PLAINTEXT);
    });

    it('RED: a box sealed to another key, or with one flipped byte, does not open', () => {
        const other = new Uint8Array(32).fill(9);
        const wrong = backend.toB64u(backend.sealToKey(new Uint8Array(32).fill(1).map((_, i) => i + 1), new TextEncoder().encode('x')));
        void other;
        expect(openThreadMessage(kp.secretKey, wrong)).toBeNull();
        const good = backend.sealToKey(kp.publicKey, new TextEncoder().encode('x'));
        good[good.length - 1] ^= 1;
        expect(openThreadMessage(kp.secretKey, backend.toB64u(good))).toBeNull();
    });
});

describe('openMailboxItem', () => {
    it('a PE v2 is verified: its hash, id and device must be exactly the PE the item names', () => {
        const pe = agentPe(1);
        const ok = openMailboxItem(kp.secretKey, openThreadMessage, item('m1', pe, seal(JSON.stringify(pe))));
        expect(ok).toMatchObject({ format: 'pe_v2', id: pe.pe_id, hash: pe.pe_hash });
        // RED: the item names a different hash.
        expect(openMailboxItem(kp.secretKey, openThreadMessage, item('m2', { ...pe, pe_hash: 'f'.repeat(64) }, seal(JSON.stringify(pe))))).toBeNull();
        // RED: the PE inside was altered after hashing.
        expect(openMailboxItem(kp.secretKey, openThreadMessage, item('m3', pe, seal(JSON.stringify({ ...pe, action_type: 'send' }))))).toBeNull();
        // RED: another PE id than the item names.
        expect(openMailboxItem(kp.secretKey, openThreadMessage, item('m4', { ...pe, pe_id: 'other' }, seal(JSON.stringify(pe))))).toBeNull();
        // RED: filed under a device that did not make it.
        expect(openMailboxItem(kp.secretKey, openThreadMessage, item('m5', { ...pe, device_id: 'device_else' }, seal(JSON.stringify(pe))))).toBeNull();
    });

    it('a relay-authored PE v2 (no pe_hash of its own) verifies against the hash it recomputes', () => {
        const { pe_hash: _h, ...bare } = agentPe(2, 'relay:user_1');
        void _h;
        const opened = openMailboxItem(kp.secretKey, openThreadMessage, item('m6', { pe_id: bare.pe_id, device_id: 'relay:user_1' }, seal(JSON.stringify(bare))));
        expect(opened?.hash).toBe(peHashOf(bare as PeV2));
    });

    it('a pre-meter v1 envelope (no schema) is kept VERBATIM, keyed by its id', () => {
        const v1 = { id: 'pe_legacy_1', hash: 'h'.repeat(64), prev_hash: 'GENESIS', timestamp: 1_780_000_000_000, action_type: 'wallet_created', metadata: { any: 'shape' } };
        const opened = openMailboxItem(kp.secretKey, openThreadMessage, item('m7', { pe_id: 'pe_legacy_1' }, seal(JSON.stringify(v1))));
        expect(opened).toEqual({ format: 'v1_envelope', id: 'pe_legacy_1', record: v1, hash: v1.hash });
        // A v1 envelope without its own hash is kept too (identity = sha256 of its canonical JSON).
        const noHash = { id: 'pe_legacy_2', action_type: 'x' };
        expect(openMailboxItem(kp.secretKey, openThreadMessage, item('m8', { pe_id: 'pe_legacy_2' }, seal(JSON.stringify(noHash))))?.format).toBe('v1_envelope');
    });

    it('drops only a box that does not open or is not a JSON object', () => {
        expect(openMailboxItem(kp.secretKey, openThreadMessage, item('m9', { pe_id: 'x' }, seal('not json')))).toBeNull();
        expect(openMailboxItem(kp.secretKey, openThreadMessage, item('m10', { pe_id: 'x' }, seal('[1,2]')))).toBeNull();
        expect(openMailboxItem(kp.secretKey, openThreadMessage, item('m11', { pe_id: 'x' }, 'AAAA'))).toBeNull();
    });
});

function drainer(relay: FakeRelay, store: Awaited<ReturnType<typeof openStore>>['store'], order: string[]) {
    return new PhoneBatcher({
        store,
        transport: {
            ...relay,
            postBatch: (b) => relay.postBatch(b),
            getTip: () => relay.getTip(),
            getProofs: (a) => relay.getProofs(a),
            getMailbox: (a, l) => relay.getMailbox(a, l),
            ackMailbox: async (ids) => { order.push(`ack:${ids.length}`); return relay.ackMailbox(ids); },
        },
        messageSecretKey: async () => kp.secretKey,
        openBox: openThreadMessage,
    });
}

describe('drain: file locally, acknowledge, then back up', () => {
    it('restores the encrypted cloud copy after the phone and relay copies are gone', async () => {
        const { store } = await openStore();
        const relay = new FakeRelay();
        const cloud = new MemoryCloudFiles();
        const pe = agentPe(52, 'relay:user_1');
        const payload = seal(JSON.stringify({ items: [item('cloud-copy', pe, seal(JSON.stringify(pe)))] }));
        const prefix = `mailbox_${bytesToHex(sha256(kp.publicKey)).slice(0, 16)}_`;
        await cloud.write(prefix + sha256HexOfText(payload), payload);
        await cloud.write(prefix + 'f'.repeat(64), payload);
        const batcher = drainer(relay, store, []);
        const restored = await batcher.restoreCloudMailbox(cloud, async () => kp.secretKey);
        expect(restored).toMatchObject({ found: true, received: 1, refused: [prefix + 'f'.repeat(64)] });
        expect((await store.listReceivedRows()).map(row => row.pe_hash)).toEqual([pe.pe_hash]);
        expect(relay.mailboxCalls).toHaveLength(0);
    });
    it('files an already acknowledged native receipt without contacting the relay and keeps its backup queued', async () => {
        const { store } = await openStore();
        const pe = agentPe(51);
        const remove = vi.fn(async () => undefined);
        let unlocked = false;
        const relay = new FakeRelay();
        const acknowledge = vi.fn(async (ids: readonly string[]) => relay.ackMailbox(ids));
        const batcher = new PhoneBatcher({
            store,
            transport: {
                postBatch: b => relay.postBatch(b), getTip: () => relay.getTip(),
                getProofs: a => relay.getProofs(a), getMailbox: (a, l) => relay.getMailbox(a, l),
                ackMailbox: acknowledge,
            },
            messageSecretKey: async () => unlocked ? kp.secretKey : null,
            openBox: openThreadMessage,
            stagedMailbox: {
                staged: async after => after ? null : {
                    name: 'stored',
                    text: JSON.stringify({ items: [item('durable', pe, seal(JSON.stringify(pe)))] }),
                },
                remove,
            },
        });
        expect(await batcher.fileStagedMailbox()).toBe(0);
        expect(remove).not.toHaveBeenCalled();
        unlocked = true;
        expect(await batcher.fileStagedMailbox()).toBe(1);
        expect(store.pendingUploadCount()).toBeGreaterThan(0);
        expect(remove).toHaveBeenCalledWith('stored');
        expect(acknowledge).not.toHaveBeenCalled();
        expect(relay.mailboxCalls).toHaveLength(0);
    });
    it('retries the original box when a compressed copy cannot be opened', async () => {
        const { store } = await openStore();
        const relay = new FakeRelay();
        const pe = agentPe(1);
        const original = item('m1', pe, seal(JSON.stringify(pe)));
        const getMailbox = vi.fn(async (_after: string | null, _limit: number, compact = true) => {
            relay.mailbox = compact ? [{ ...original, box: 'bad', box_codec: 'deflate-raw' }] : [original];
            return relay.getMailbox(null, 100);
        });
        const batcher = new PhoneBatcher({
            store,
            transport: {
                postBatch: body => relay.postBatch(body), getTip: () => relay.getTip(),
                getProofs: after => relay.getProofs(after), getMailbox, ackMailbox: ids => relay.ackMailbox(ids),
            },
            messageSecretKey: async () => kp.secretKey,
            openBox: openThreadMessage,
                    });
        expect(await batcher.drainMailbox()).toMatchObject({ ok: false, received: 0, acked: 0 });
        expect(await batcher.drainMailbox()).toMatchObject({ ok: true, received: 1, acked: 1 });
        expect(getMailbox.mock.calls[1]).toEqual([null, MAILBOX_PAGE_SIZE, false]);
    });

    it('retries a locally filed item when the acknowledgement could not reach the relay', async () => {
        const { files, store } = await openStore();
        const relay = new FakeRelay();
        const pe = agentPe(1);
        relay.mailbox = [item('m1', pe, seal(JSON.stringify(pe)))];
        const postAck = relay.ackMailbox.bind(relay);
        relay.ackMailbox = async () => ({ status: null, body: null, error: 'timeout' });
        const batcher = drainer(relay, store, []);
        const failed = await batcher.drainMailbox();
        expect(failed).toMatchObject({ ok: false, received: 1, acked: 0 });
        expect(mailboxDelayAfter(failed)).toBe(METER_MAILBOX_RETRY_MS);
        expect(await store.readMailboxAcknowledgements()).toEqual(['m1']);
        relay.ackMailbox = async ids => {
            relay.mailbox = relay.mailbox.filter(row => !ids.includes(String(row.id)));
            return postAck(ids);
        };
        const restored = (await openStore(files)).store;
        const nextOrder: string[] = [];
        expect(await drainer(relay, restored, nextOrder).drainMailbox()).toMatchObject({ ok: true, received: 0, acked: 1 });
        expect(nextOrder).toEqual(['ack:1']);
        expect(await restored.readMailboxAcknowledgements()).toEqual([]);
    });

    it('files and acknowledges both v1 and v2 before cloud backup while refused boxes stay unacknowledged', async () => {
        const { store } = await openStore();
        const relay = new FakeRelay();
        const pe = agentPe(1);
        const v1 = { id: 'pe_legacy_9', hash: 'a'.repeat(64), timestamp: 1, action_type: 'send' };
        relay.mailbox = [
            item('m1', pe, seal(JSON.stringify(pe))),
            item('m2', { pe_id: 'pe_legacy_9' }, seal(JSON.stringify(v1))),
            item('m3', { pe_id: 'bad' }, seal('not json')),
        ];
        const order: string[] = [];
        const report = await drainer(relay, store, order).drainMailbox();
        expect(report).toMatchObject({ ok: true, received: 2, acked: 2, refused: 1, skipped: null });
        expect(order).toEqual(['ack:2']);
        expect(store.pendingUploadCount()).toBeGreaterThan(0);
        expect(relay.acked.flat()).toEqual(['m1', 'm2']);
        const received = await store.listReceived();
        expect(received.map((r) => [r.pe_id, r.format])).toEqual([['agent_pe_1', 'pe_v2'], ['pe_legacy_9', 'v1_envelope']]);
        expect(received[1].pe).toEqual(v1); // verbatim
    });

    it('acknowledges while cloud storage is offline and restores the records once backup runs again', async () => {
        const { files, store } = await openStore();
        const relay = new FakeRelay();
        const pe = agentPe(1, 'relay:user_1');
        relay.mailbox = [item('relay-id', pe, seal(JSON.stringify(pe)))];
        const cloud = new MemoryCloudFiles();
        cloud.online = false;
        const saltHex = 'ab'.repeat(16);
        const key = await deriveArchiveKey(MNEMONIC, saltHex);
        const keys = { current: async () => ({ saltHex, key }), forSalt: async () => key, adopt: async () => undefined };
        expect(await drainer(relay, store, []).drainMailbox()).toMatchObject({ received: 1, acked: 1 });
        expect(relay.acked.flat()).toEqual(['relay-id']);
        const reopened = (await openStore(files)).store;
        const backup = new PeCloudBackup({ store: reopened, cloud, keys, randomBytes });
        expect(await backup.backup()).toMatchObject({ state: 'cloud_unavailable' });
        cloud.online = true;
        expect(await backup.backup()).toMatchObject({ ok: true });
        const fresh = (await openStore(new MemoryMeterFiles(), 'device_restored')).store;
        expect((await new PeCloudBackup({ store: fresh, cloud, keys, randomBytes }).restore()).received).toBe(1);
    });

    it('leaves relay copies untouched if a local record write fails', async () => {
        const { files, store } = await openStore();
        const relay = new FakeRelay();
        const pe = agentPe(1);
        relay.mailbox = [item('m1', pe, seal(JSON.stringify(pe)))];
        const write = files.writeAtomic.bind(files);
        vi.spyOn(files, 'writeAtomic').mockImplementation(async (path, value) => {
            if (path.startsWith('received/')) throw new Error('disk unavailable');
            await write(path, value);
        });
        expect(await drainer(relay, store, []).drainMailbox()).toMatchObject({ ok: false, acked: 0 });
        expect(relay.acked).toEqual([]);
    });

    it('no message key → nothing opened, nothing acked (skipped: no_key)', async () => {
        const { store } = await openStore();
        const relay = new FakeRelay();
        const pe = agentPe(1);
        relay.mailbox = [item('m1', pe, seal(JSON.stringify(pe)))];
        const b = new PhoneBatcher({ store, transport: relay, messageSecretKey: async () => null, openBox: openThreadMessage });
        expect(await b.drainMailbox()).toMatchObject({ skipped: 'no_key', acked: 0, received: 0 });
    });

    it('checkpoints the first page, batches later pages and files redelivered records only once', async () => {
        const { store } = await openStore();
        const relay = new FakeRelay();
        const n = MAILBOX_PAGE_SIZE * 2 + 37;
        relay.mailbox = Array.from({ length: n }, (_, i) => {
            const v1 = { id: `pe_hist_${i}`, hash: i.toString(16).padStart(64, '0'), timestamp: i + 1, action_type: 'ai_conversation' };
            return item(`h${i}`, { pe_id: v1.id }, seal(JSON.stringify(v1)));
        });
        const order: string[] = [];
        const report = await drainer(relay, store, order).drainMailbox();
        expect(report).toMatchObject({ received: n, acked: n });
        expect(relay.mailboxCalls.map(call => call.limit)).toEqual([100, 200]);
        expect(order).toEqual(['ack:100', 'ack:137']);
        expect(relay.acked.flat()).toHaveLength(n);
        expect(store.receivedCount()).toBe(n);
        // The relay hands the same items back (an ack was lost): filed once, acked again.
        const again = await drainer(relay, store, []).drainMailbox();
        expect(again).toMatchObject({ received: 0, acked: n });
        expect(store.receivedCount()).toBe(n);
    });
});

describe('a long drain never holds the screens (the app must not freeze while a backlog files)', () => {
    function backlogOf(n: number, tag: string): Record<string, unknown>[] {
        return Array.from({ length: n }, (_, i) => {
            const v1 = { id: `pe_${tag}_${i}`, hash: i.toString(16).padStart(64, '0'), timestamp: i + 1, action_type: 'ai_conversation' };
            return item(`${tag}${i}`, { pe_id: v1.id }, seal(JSON.stringify(v1)));
        });
    }

    it('gives the thread back by elapsed time: no stretch opens more than one slice of boxes (RED: a slice that never ends is one stretch)', async () => {
        const n = MAILBOX_PAGE_SIZE * 3 + 20;
        const SLICE = 10; // the clock is the work: one tick per box opened
        const run = async (sliceMs: number): Promise<{ stretches: number[]; opened: number }> => {
            const { store } = await openStore();
            const relay = new FakeRelay();
            relay.mailbox = backlogOf(n, 'y');
            let opened = 0;
            let since = 0;
            const stretches: number[] = [];
            const b = new PhoneBatcher({
                store, transport: relay, messageSecretKey: async () => kp.secretKey,
                openBox: (secret, box) => { opened += 1; return openThreadMessage(secret, box); },
                    budget: () => cpuBudget({ sliceMs, now: () => opened, yieldToUi: async () => { stretches.push(opened - since); since = opened; } }),
            });
            expect(await b.drainMailbox()).toMatchObject({ received: n, acked: n });
            stretches.push(opened - since);
            return { stretches, opened };
        };
        const paced = await run(SLICE);
        expect(paced.opened).toBe(n);
        expect(paced.stretches.length).toBeGreaterThan(n / SLICE - 1);
        expect(Math.max(...paced.stretches)).toBeLessThanOrEqual(SLICE + 1);
        // RED control: the same measurement with a slice that never ends sees one unbroken stretch.
        const unpaced = await run(Number.POSITIVE_INFINITY);
        expect(unpaced.stretches).toEqual([n]);
    });

    it('reports how many records are left to file, counting down, and clears when filing ends (RED: an older relay with no count shows no number)', async () => {
        const n = MAILBOX_PAGE_SIZE * 2 + 30;
        const seen: (number | null | 'done')[] = [];
        const { store } = await openStore();
        const relay = new FakeRelay();
        relay.mailbox = backlogOf(n, 'p');
        const b = new PhoneBatcher({
            store, transport: relay, messageSecretKey: async () => kp.secretKey, openBox: openThreadMessage,
            onMailboxProgress: (p) => { seen.push(p === null ? 'done' : p.remaining); },
        });
        await b.drainMailbox();
        const counts = seen.filter((x): x is number => typeof x === 'number');
        expect(counts[0]).toBe(n);
        expect(counts).toEqual([...counts].sort((x, y) => y - x));
        expect(counts).toContain(n - MAILBOX_PAGE_SIZE);
        expect(seen[seen.length - 1]).toBe('done');

        const older = new FakeRelay();
        older.countWaiting = false;
        older.mailbox = backlogOf(5, 'q');
        const seenOld: (number | null | 'done')[] = [];
        const other = await openStore();
        await new PhoneBatcher({
            store: other.store, transport: older, messageSecretKey: async () => kp.secretKey, openBox: openThreadMessage,
            onMailboxProgress: (p) => { seenOld.push(p === null ? 'done' : p.remaining); },
        }).drainMailbox();
        expect(seenOld[0]).toBeNull();
        expect(seenOld[seenOld.length - 1]).toBe('done');
        // Nothing waiting: the line never shows.
        const empty: unknown[] = [];
        const none = await openStore();
        await new PhoneBatcher({
            store: none.store, transport: new FakeRelay(), messageSecretKey: async () => kp.secretKey, openBox: openThreadMessage,
            onMailboxProgress: (p) => { empty.push(p); },
        }).drainMailbox();
        expect(empty.filter((p) => p !== null)).toEqual([]);
    });

    it('closing the app mid-drain loses nothing and files nothing twice: what was not acknowledged stays on the relay and the next unlock finishes it', async () => {
        const n = MAILBOX_PAGE_SIZE * 3 + 7;
        const { files, store } = await openStore();
        const relay = new FakeRelay();
        relay.mailbox = backlogOf(n, 'k');
        // Two pages are filed before suspension, and only the first acknowledgement succeeds.
        const deliverAck = relay.ackMailbox.bind(relay);
        let acks = 0;
        relay.ackMailbox = async ids => {
            if (++acks === 2) return { status: null, body: null, error: 'suspended' };
            return deliverAck(ids);
        };
        const killed = new PhoneBatcher({
            store,
            transport: relay,
            messageSecretKey: async () => kp.secretKey, openBox: openThreadMessage,

        });
        expect(await killed.drainAfterUnlock()).toMatchObject({ ok: false });
        expect(relay.acked.flat()).toHaveLength(MAILBOX_PAGE_SIZE);
        expect(store.receivedCount()).toBe(300);

        // The relay drops the checkpointed page. Everything else is retried on the next unlock.
        relay.mailbox = relay.mailbox.slice(MAILBOX_PAGE_SIZE);
        const reopened = await openStore(files);
        const next = new PhoneBatcher({
            store: reopened.store, transport: relay, messageSecretKey: async () => kp.secretKey, openBox: openThreadMessage,
                    });
        expect(await next.drainAfterUnlock()).toMatchObject({
            ok: true, received: n - 300, acked: n - MAILBOX_PAGE_SIZE,
        });
        expect(reopened.store.receivedCount()).toBe(n);
        const ids = (await reopened.store.listReceivedRows()).map((r) => r.mailbox_id);
        expect(new Set(ids).size).toBe(n);
        expect(new Set(relay.acked.flat()).size).toBe(n);
    });
});

describe('the PE export drains the mailbox first, and names what stays on the relay', () => {
    function bigMailbox(n: number): Record<string, unknown>[] {
        return Array.from({ length: n }, (_, i) => {
            const v1 = { id: `pe_hist_${i}`, hash: i.toString(16).padStart(64, '0'), timestamp: i + 1, action_type: 'ai_conversation' };
            return item(`h${i}`, { pe_id: v1.id }, seal(JSON.stringify(v1)));
        });
    }

    it('files every available page for export when the acknowledgement endpoint is unavailable', async () => {
        const n = MAILBOX_PAGE_SIZE * 2 + 5;
        const { store } = await openStore();
        const relay = new FakeRelay();
        relay.mailbox = bigMailbox(n);
        relay.ackMailbox = async () => ({ status: null, body: null, error: 'offline' });
        const b = drainer(relay, store, []);
        const state = await drainMailboxForPhoneExport({
            drain: () => b.drainMailbox({ continueOnAcknowledgementFailure: true }),
            getMailbox: (a, l) => relay.getMailbox(a, l),
            filedIds: async () => new Set((await store.listReceivedRows()).map((r) => r.mailbox_id)),
        });
        expect(store.receivedCount()).toBe(n);
        expect(relay.acked).toEqual([]);
        expect(state).toEqual({ waiting: 0, truncated: false, reason: null });
        expect(phoneMailboxIncompleteOf(state)).toEqual([]);
    }, 60_000);

    it('RED: items the key cannot open stay on the relay and are counted by name in the export', async () => {
        const { store } = await openStore();
        const relay = new FakeRelay();
        const pe = agentPe(1);
        relay.mailbox = [item('m1', pe, seal(JSON.stringify(pe))), item('m2', { pe_id: 'x' }, seal('not json')), item('m3', { pe_id: 'y' }, 'AAAA')];
        const b = drainer(relay, store, []);
        const state = await drainMailboxForPhoneExport({
            drain: () => b.drainMailbox({ continueOnAcknowledgementFailure: true }),
            getMailbox: (a, l) => relay.getMailbox(a, l),
            filedIds: async () => new Set((await store.listReceivedRows()).map((r) => r.mailbox_id)),
        });
        expect(store.receivedCount()).toBe(1);
        expect(state).toEqual({ waiting: 2, truncated: false, reason: expect.stringMatching(/^unopenable: 2 item/) });
        expect(phoneMailboxIncompleteOf(state)).toEqual([{ what: 'mailbox: 2 PE(s) sealed to you still waiting on the relay', reason: state.reason }]);
    });

    it('RED: no key (Face ID declined) → every waiting item is counted; an unreadable mailbox is "not counted", never empty', async () => {
        const { store } = await openStore();
        const relay = new FakeRelay();
        const pe = agentPe(1);
        relay.mailbox = [item('m1', pe, seal(JSON.stringify(pe)))];
        const b = new PhoneBatcher({ store, transport: relay, messageSecretKey: async () => null, openBox: openThreadMessage });
        const noKey = await drainMailboxForPhoneExport({
            drain: () => b.drainMailbox({ continueOnAcknowledgementFailure: true }),
            getMailbox: (a, l) => relay.getMailbox(a, l),
            filedIds: async () => new Set(),
        });
        expect(noKey).toEqual({ waiting: 1, truncated: false, reason: expect.stringMatching(/^no_message_key:/) });
        const down = await drainMailboxForPhoneExport({
            drain: async () => ({ ok: false, received: 0, skipped: null, refused: 0 }),
            getMailbox: async () => ({ status: null, body: null, error: 'offline' }),
            filedIds: async () => new Set(),
        });
        expect(down.waiting).toBeNull();
        expect(phoneMailboxIncompleteOf(down)[0].reason).toMatch(/^mailbox_not_counted: mailbox_unreachable/);
        expect(phoneMailboxIncompleteOf(undefined)[0].reason).toMatch(/^mailbox_not_checked:/);
    });
});

describe('a skipped drain never consumes the day ', () => {
    const HOUR = 60 * 60 * 1000;
    function clocked(relay: FakeRelay, store: Awaited<ReturnType<typeof openStore>>['store'], key: { current: Uint8Array | null }) {
        let clock = 1_800_000_000_000;
        const batcher = new PhoneBatcher({
            store, transport: relay, now: () => clock, resendDelayMs: 0,
            messageSecretKey: async () => key.current, openBox: openThreadMessage,
        });
        return { batcher, advance: (ms: number) => { clock += ms; } };
    }

    it('no key at the daily check (still locked) → tried again within the hour, not a day later; a complete drain then waits the day', async () => {
        const { store } = await openStore();
        const relay = new FakeRelay();
        const pe = agentPe(1);
        relay.mailbox = [item('m1', pe, seal(JSON.stringify(pe)))];
        const key: { current: Uint8Array | null } = { current: null };
        const { batcher, advance } = clocked(relay, store, key);
        await batcher.tick('foreground');
        expect(relay.mailboxCalls).toHaveLength(1);
        expect(store.receivedCount()).toBe(0);
        key.current = kp.secretKey; // the person unlocked
        advance(HOUR + 1);
        await batcher.tick('timer');
        expect(relay.mailboxCalls).toHaveLength(2);
        expect(store.receivedCount()).toBe(1);
        expect(relay.acked.flat()).toEqual(['m1']);
        advance(2 * HOUR);
        await batcher.tick('timer');
        expect(relay.mailboxCalls).toHaveLength(2); // complete → next check a day out
    });

    it('right after an unlock the mailbox is drained whatever the schedule says, and the day counts from there', async () => {
        const { store } = await openStore();
        const relay = new FakeRelay();
        const key: { current: Uint8Array | null } = { current: kp.secretKey };
        const { batcher, advance } = clocked(relay, store, key);
        await batcher.tick('timer'); // empty mailbox: a complete drain, next due in a day
        expect(relay.mailboxCalls).toHaveLength(1);
        const pe = agentPe(2);
        relay.mailbox = [item('m2', pe, seal(JSON.stringify(pe)))];
        advance(HOUR);
        await batcher.tick('timer');
        expect(relay.mailboxCalls).toHaveLength(1); // not due
        expect(await batcher.drainAfterUnlock()).toMatchObject({ ok: true, received: 1, acked: 1, skipped: null });
        expect(relay.mailboxCalls).toHaveLength(2);
        advance(2 * HOUR);
        await batcher.tick('timer');
        expect(relay.mailboxCalls).toHaveLength(2);
    });

    it('mailboxDelayAfter: only a complete drain books the day', () => {
        expect(mailboxDelayAfter({ ok: true, received: 3, acked: 3, skipped: null, refused: 0 })).toBe(METER_MAILBOX_INTERVAL_MS);
        expect(mailboxDelayAfter({ ok: true, received: 0, acked: 0, skipped: 'no_key', refused: 0 })).toBe(METER_MAILBOX_RETRY_MS);
        expect(mailboxDelayAfter({ ok: false, received: 0, acked: 0, skipped: null, refused: 0 })).toBe(METER_MAILBOX_RETRY_MS);
    });
});
