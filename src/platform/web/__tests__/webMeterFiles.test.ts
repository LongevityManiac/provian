/**
 * The web app's PE store files: the same contract as the phone's (MemoryMeterFiles is the
 * reference), kept in IndexedDB. Without them the web wallet kept no PEs at all.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Platform } from 'react-native';
import type { ArchiveObjectCache } from '../../../core/meter/archiveObjectCache';
import { MemoryMeterFiles, type MeterFiles } from '../../../core/meter/meterFiles';
import { createWebArchiveObjectCache, createWebMeterFiles, type WebTextKv } from '../webMeterFiles';

function mapKv(): WebTextKv & { map: Map<string, string> } {
    const map = new Map<string, string>();
    return {
        map,
        get: async (k) => map.get(k) ?? null,
        set: async (k, v) => { map.set(k, v); },
        delete: async (k) => { map.delete(k); },
        keysWithPrefix: async (p) => [...map.keys()].filter(k => k.startsWith(p)).sort(),
    };
}

async function exercise(files: MeterFiles): Promise<unknown[]> {
    await files.writeAtomic('chains/dev1/000001.json', '{"a":1}');
    await files.writeAtomic('chains/dev1/000002.json', '{"a":2}');
    await files.writeAtomic('chains/dev2/000001.json', '{"b":1}');
    await files.writeAtomic('chains/dev1/000001.json', '{"a":"replaced"}');
    await files.writeAtomic('inflight.json', '{"batch":1}');
    const out: unknown[] = [
        await files.read('chains/dev1/000001.json'),
        await files.read('missing.json'),
        await files.list('chains'),
        await files.list('chains/'),
        await files.list('chains/dev1'),
        await files.list('nothing'),
    ];
    await files.removeTransient('inflight.json');
    out.push(await files.read('inflight.json'));
    out.push(await files.removeTransient('chains/dev1/000001.json').then(() => 'removed', (e: Error) => e.message));
    out.push(await files.read('chains/dev1/000001.json'));
    return out;
}

describe('the web PE store files', () => {
    it('RED: behave exactly as the reference store does', async () => {
        const web = await exercise(createWebMeterFiles(mapKv()));
        const reference = await exercise(new MemoryMeterFiles());
        expect(web).toEqual(reference);
        expect(web[2]).toEqual(['dev1', 'dev2']);
        expect(web[7]).toBe('meter_files_refuse_remove:chains/dev1/000001.json');
    });

    it('keep every record under one root, apart from the rest of the browser store', async () => {
        const kv = mapKv();
        await createWebMeterFiles(kv).writeAtomic('legacy/2026-12/x.json', '[]');
        expect([...kv.map.keys()]).toEqual(['meter:pe_meter/legacy/2026-12/x.json']);
    });

    it('the Archive cache keeps the newest days and drops the oldest past its bound', async () => {
        const kv = mapKv();
        const cache = createWebArchiveObjectCache(kv, 2);
        await cache.put('0xabc/2026-12-01', 'one');
        await cache.put('0xabc/2026-12-02', 'two');
        await cache.put('0xabc/2026-12-01', 'one again');
        await cache.put('0xabc/2026-12-03', 'three');
        expect(await cache.get('0xabc/2026-12-02')).toBeNull();
        expect(await cache.get('0xabc/2026-12-01')).toBe('one again');
        expect(await cache.get('0xabc/2026-12-03')).toBe('three');
    });

});

/**
 * The production wiring, run: in the web app the meter's store and its Archive cache land in this
 * browser's IndexedDB and every store write moves the tabs' shared marker; the phone uses neither.
 */
describe('the meter the app builds', () => {
    const idb = new Map<string, unknown>();
    const local = new Map<string, string>();
    const realOs = Platform.OS;

    async function freshMeter(os: string) {
        vi.resetModules();
        idb.clear();
        local.clear();
        (Platform as { OS: string }).OS = os;
        (globalThis as { localStorage?: unknown }).localStorage = {
            getItem: (k: string) => local.get(k) ?? null,
            setItem: (k: string, v: string) => { local.set(k, v); },
        };
        vi.doMock('../webKv', async (orig) => ({
            ...(await orig<typeof import('../webKv')>()),
            idbGet: async (k: string) => idb.get(k),
            idbSet: async (k: string, v: unknown) => { idb.set(k, v); },
            idbDelete: async (k: string) => { idb.delete(k); },
            idbKeysWithPrefix: async (p: string) => [...idb.keys()].filter((k) => k.startsWith(p)).sort(),
        }));
        const runtime = await import('../../../core/meter/phoneMeterRuntime');
        return runtime.getPhoneMeter();
    }

    afterEach(() => {
        (Platform as { OS: string }).OS = realOs;
        delete (globalThis as { localStorage?: unknown }).localStorage;
        vi.doUnmock('../webKv');
        vi.resetModules();
    });

    function objectCache(meter: Awaited<ReturnType<typeof freshMeter>>): ArchiveObjectCache | undefined {
        return (meter.archive as unknown as { options: { objectCache?: ArchiveObjectCache } } | null)?.options.objectCache;
    }

    it('web: PEs and pulled Archive days are kept in IndexedDB, and every store write tells the other tabs', async () => {
        const meter = await freshMeter('web');
        await meter.store.open('device_web');
        expect(idb.get('meter:pe_meter/own.json')).toBe(JSON.stringify({ device_id: 'device_web' }));
        const marker = local.get('provian_meter_store_generation_v1');
        expect(marker).toMatch(/^tab_.+:\d+$/);
        await objectCache(meter)!.put('0xabc/2026-12-01', 'sealed day');
        expect(idb.get('archive_cache:0xabc_2026-12-01.pea')).toBe('sealed day');
    });

    it('RED control: the phone writes neither to IndexedDB nor to the tabs\' marker', async () => {
        const meter = await freshMeter('ios');
        await meter.store.open('device_phone').catch(() => undefined);
        expect([...idb.keys()].filter((k) => k.startsWith('meter:'))).toEqual([]);
        expect(local.has('provian_meter_store_generation_v1')).toBe(false);
    });
});
