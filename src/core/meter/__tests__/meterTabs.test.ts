/**
 * Two browser tabs share one PE store (one IndexedDB) and each runs its own meter. They take turns
 * through the web tab lock and reload when the other tab wrote: no PE is lost or overwritten, the
 * chain stays whole, and the batches the relay accepts follow one sequence. Also: a wallet removed
 * and replaced in the same tab starts its own chain; a meter with no wallet makes no relay calls.
 *
 * These run the real PhoneMeter, store, batcher and tab lock over shared in-memory files, a shared
 * `localStorage`, and a Web Locks fake that really serializes (two tabs = two meter instances).
 */
import { describe, expect, it } from 'vitest';
import { randomBytes } from '@noble/hashes/utils';
import type { ProvenanceEnvelope } from '../../provenance/types';
import { MemoryCloudFiles } from '../cloudFiles';
import { MemoryMeterFiles } from '../meterFiles';
import { deriveArchiveKey, type BackupKeyProvider } from '../peCloudBackup';
import { METER_CUTOVER_KEY, PhoneMeter, type KeyValue } from '../phoneMeter';
import { PhonePeStore, verifyDeviceChain } from '../phonePeStore';
import {
    createWebArchiveObjectCache,
    createWebMeterTabLock,
    type BrowserLocks,
    type SharedTabStorage,
    type WebTextKv,
} from '../../../platform/web/webMeterFiles';
import { envelope, FakeRelay, T0 } from './meterTestkit';

const MNEMONIC = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

/** Web Locks as a browser gives them: one holder per name at a time, across every tab. */
class FakeLocks implements BrowserLocks {
    private readonly queues = new Map<string, Promise<unknown>>();
    held = 0;
    maxHeld = 0;
    request<T>(name: string, _options: { mode: 'exclusive' }, callback: () => Promise<T>): Promise<T> {
        const prior = this.queues.get(name) ?? Promise.resolve();
        const run = prior.then(async () => {
            this.held += 1;
            this.maxHeld = Math.max(this.maxHeld, this.held);
            try { return await callback(); } finally { this.held -= 1; }
        });
        this.queues.set(name, run.catch(() => undefined));
        return run;
    }
}

class SharedStorage implements SharedTabStorage {
    readonly m = new Map<string, string>();
    getItem(k: string) { return this.m.get(k) ?? null; }
    setItem(k: string, v: string) { this.m.set(k, v); }
}

/** The browser's AsyncStorage (localStorage underneath): one for every tab. */
class MemKv implements KeyValue {
    readonly m = new Map<string, string>();
    async getItem(k: string) { return this.m.get(k) ?? null; }
    async setItem(k: string, v: string) { this.m.set(k, v); }
    async removeItem(k: string) { this.m.delete(k); }
}

/** IndexedDB-like files whose every operation yields, so two tabs' work really interleaves. */
class SlowFiles extends MemoryMeterFiles {
    override async read(path: string) { await new Promise((r) => setTimeout(r, 0)); return super.read(path); }
    override async writeAtomic(path: string, text: string) { await new Promise((r) => setTimeout(r, 0)); return super.writeAtomic(path, text); }
}

async function keys(): Promise<BackupKeyProvider> {
    const salt = 'ab'.repeat(16);
    return {
        current: async () => ({ saltHex: salt, key: await deriveArchiveKey(MNEMONIC, salt) }),
        forSalt: async (s) => deriveArchiveKey(MNEMONIC, s),
        adopt: async () => {},
    };
}

interface Browser {
    files: MemoryMeterFiles;
    kv: MemKv;
    storage: SharedStorage;
    locks: FakeLocks | null;
    relay: FakeRelay;
    hot: ProvenanceEnvelope[];
    device: { id: string };
}

function browser(locks: FakeLocks | null = new FakeLocks()): Browser {
    return { files: new SlowFiles(), kv: new MemKv(), storage: new SharedStorage(), locks, relay: new FakeRelay(), hot: [], device: { id: 'device_web1' } };
}

let tabs = 0;
async function tab(b: Browser, opts: { lock?: boolean; hasWallet?: () => boolean } = {}): Promise<PhoneMeter> {
    tabs += 1;
    const tabLock = opts.lock === false ? undefined : createWebMeterTabLock({
        storage: b.storage, locks: b.locks, tabId: `tab${tabs}`, now: () => T0 + 50_000_000, setInterval: () => 0,
    });
    return new PhoneMeter({
        files: b.files,
        ...(tabLock ? { tabLock } : {}),
        ...(opts.hasWallet ? { hasWallet: opts.hasWallet } : {}),
        cloud: new MemoryCloudFiles(),
        transport: b.relay,
        backupKeys: await keys(),
        kv: b.kv,
        activity: { hot: async () => b.hot, archived: async () => [], restore: async (e) => e.length },
        deviceId: async () => b.device.id,
        detailHash: async () => 'd'.repeat(64),
        messageSecretKey: async () => null,
        openBox: () => null,
        randomBytes: (n) => randomBytes(n),
        isForeground: () => true,
        now: () => T0 + 50_000_000,
    });
}

/** What is actually in the browser's store, read cold (as a newly opened tab would). */
async function onDisk(b: Browser, device = b.device.id) {
    const store = new PhonePeStore(b.files);
    await store.open(device);
    const chain = await store.chain(device);
    const pes = await chain.allPes();
    return { store, chain, pes, verdict: verifyDeviceChain(device, pes) };
}

function acts(b: Browser, n: number): ProvenanceEnvelope[] {
    const cut = Number(b.kv.m.get(METER_CUTOVER_KEY));
    const out = Array.from({ length: n }, (_, i) => envelope({ timestamp: cut + 1 + i }));
    b.hot.push(...out);
    return out;
}

describe('two tabs, one PE store', () => {
    it('no PE is lost or overwritten, whether the tabs record one after the other or at once', async () => {
        const b = browser();
        const a = await tab(b);
        const c = await tab(b);
        await a.start();
        await c.start();
        const [e1, e2, e3, e4, e5, e6] = acts(b, 6);
        // One after the other: tab C's view of the chain is out of date when it records.
        await a.record([e1]);
        await c.record([e2]);
        // At once.
        await Promise.all([a.record([e3]), c.record([e4]), a.record([e5]), c.record([e6])]);

        const disk = await onDisk(b);
        expect(disk.pes.map((p) => p.pe.pe_id).sort()).toEqual([e1, e2, e3, e4, e5, e6].map((e) => e.envelope_id).sort());
        expect(disk.verdict).toEqual({ ok: true });
        expect(disk.pes.map((p) => p.index)).toEqual([0, 1, 2, 3, 4, 5]);
        // Both tabs see all six.
        await a.start();
        await c.start();
        expect((await a.status()).ownPes).toBe(6);
        expect((await c.status()).ownPes).toBe(6);
        // Never two holders at once.
        expect(b.locks!.maxHeld).toBe(1);
    });

    it('the batches both tabs send follow one sequence, and the relay keeps every act', async () => {
        const b = browser();
        const a = await tab(b);
        const c = await tab(b);
        await a.start();
        await c.start();
        const [e1, e2, e3, e4] = acts(b, 4);
        await Promise.all([a.record([e1]), c.record([e2])]);
        await Promise.all([a.sendBeforeUse(), c.sendBeforeUse()]);
        await Promise.all([c.record([e3]), a.record([e4])]);
        await Promise.all([c.sendBeforeUse(), a.sendBeforeUse()]);

        const accepted = [...b.relay.receipts.values()].sort((x, y) => x.seq - y.seq);
        expect(accepted.map((r) => r.seq)).toEqual(accepted.map((_, i) => i + 1));
        expect(accepted.flatMap((r) => r.acts).length).toBe(4);
        expect(b.relay.tip.seq).toBe(accepted.length);
        for (const m of [a, c]) {
            await m.start();
            const s = await m.status();
            expect(s.halt).toBeNull();
            expect(s.unsentPes).toBe(0);
        }
        const disk = await onDisk(b);
        expect(disk.verdict).toEqual({ ok: true });
        expect(b.relay.tip.last_pe_hash).toBe(disk.pes[disk.pes.length - 1].pe.pe_hash);
    });

    it('RED control: without the tab lock, the second tab writes over the first tab\'s PE', async () => {
        const b = browser();
        const a = await tab(b, { lock: false });
        const c = await tab(b, { lock: false });
        await a.start();
        await c.start();
        const [e1, e2] = acts(b, 2);
        await a.record([e1]);
        await c.record([e2]);
        const disk = await onDisk(b);
        // Both wrote PE index 0: one of the two acts is gone from the owner's store.
        expect(disk.pes.length).toBe(1);
    });

    it('without Web Locks, the tab holding the lease files the other tab\'s records; the other tab never writes', async () => {
        const b = browser(null);
        const a = await tab(b);
        const c = await tab(b);
        await a.start();
        // Tab C is refused its turn (tab A holds the lease) ...
        await expect(c.start()).rejects.toThrow('meter_other_tab_active');
        const [e1, e2] = acts(b, 2);
        await a.record([e1]);
        await c.record([e2]);
        expect((await onDisk(b)).pes.length).toBe(1);
        // ... and its record, already in the shared history, joins the chain at tab A's next turn.
        await a.tick('timer');
        const disk = await onDisk(b);
        expect(disk.pes.map((p) => p.pe.pe_id).sort()).toEqual([e1.envelope_id, e2.envelope_id].sort());
        expect(disk.verdict).toEqual({ ok: true });
    });
});

describe('removing the wallet in a tab, then making another', () => {
    it('the retired meter does nothing more; the next meter starts its own chain and the old one is kept', async () => {
        const b = browser();
        const first = await tab(b);
        await first.start();
        await first.record(acts(b, 2));
        await first.dispose();
        // The wipe clears the device id (and the app's records); the PE files are kept.
        b.device.id = 'device_web2';
        b.kv.m.clear();
        b.hot.length = 0;
        const late = envelope({ timestamp: T0 + 60_000_000 });
        await first.record([late]);
        await first.tick('timer');
        expect((await onDisk(b, 'device_web1')).pes.length).toBe(2);

        const second = await tab(b);
        await second.start();
        await second.record(acts(b, 1));
        const fresh = await onDisk(b, 'device_web2');
        expect(fresh.pes.map((p) => p.index)).toEqual([0]);
        expect(fresh.verdict).toEqual({ ok: true });
        const old = await onDisk(b, 'device_web1');
        expect(old.pes.length).toBe(2);
        expect(old.verdict).toEqual({ ok: true });
        expect((await second.status())).toMatchObject({ ownPes: 1, otherDevicePes: 2 });
    });

    it('a meter still open when the device id changes moves to the new chain at its next turn', async () => {
        const b = browser();
        const m = await tab(b);
        await m.start();
        await m.record(acts(b, 1));
        b.device.id = 'device_web2';
        await m.record(acts(b, 1));
        expect((await onDisk(b, 'device_web1')).pes.length).toBe(1);
        const moved = await onDisk(b, 'device_web2');
        expect(moved.pes.map((p) => p.index)).toEqual([0]);
        expect(moved.verdict).toEqual({ ok: true });
    });
});

describe('no wallet yet: no relay work', () => {
    it('a tick before a wallet exists calls nothing on the relay; RED: once there is a wallet, it does', async () => {
        const b = browser();
        let wallet = false;
        const m = await tab(b, { hasWallet: () => wallet });
        await m.tick('foreground');
        await m.afterUnlock();
        expect(await m.sendBeforeUse()).toBe('not_sent');
        expect(b.relay.mailboxCalls.length + b.relay.proofsCalls + b.relay.posted.length).toBe(0);
        wallet = true;
        await m.tick('foreground');
        expect(b.relay.mailboxCalls.length + b.relay.proofsCalls).toBeGreaterThan(0);
    });
});

describe('the Archive cache across tabs', () => {
    function mapKv(): WebTextKv & { map: Map<string, string> } {
        const map = new Map<string, string>();
        const tick = () => new Promise((r) => setTimeout(r, 0));
        return {
            map,
            get: async (k) => { await tick(); return map.get(k) ?? null; },
            set: async (k, v) => { await tick(); map.set(k, v); },
            delete: async (k) => { await tick(); map.delete(k); },
            keysWithPrefix: async (p) => { await tick(); return [...map.keys()].filter((k) => k.startsWith(p)).sort(); },
        };
    }

    it('downloads at the same time keep the bound over everything stored, and an unlisted day counts as oldest', async () => {
        const kv = mapKv();
        const locks = new FakeLocks();
        const tabA = createWebArchiveObjectCache(kv, 3, locks);
        const tabB = createWebArchiveObjectCache(kv, 3, locks);
        // Left behind by an earlier version: stored, not in the list.
        kv.map.set('archive_cache:orphan.pea', 'old');
        await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? tabA : tabB).put(`0xabc/2026-12-0${i + 1}`, `day${i}`)));
        const stored = [...kv.map.keys()].filter((k) => k.startsWith('archive_cache:'));
        expect(stored.length).toBe(3);
        const order = JSON.parse(kv.map.get('archive_cache_order')!) as string[];
        expect(order.map((n) => `archive_cache:${n}`).sort()).toEqual(stored.sort());
        expect(kv.map.has('archive_cache:orphan.pea')).toBe(false);
    });
});
