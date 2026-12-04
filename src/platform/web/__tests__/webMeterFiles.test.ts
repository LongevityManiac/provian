/**
 * The web app's PE store files: the same contract as the phone's (MemoryMeterFiles is the
 * reference), kept in IndexedDB. Without them the web wallet kept no PEs at all.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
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

    it('RED: the web app uses them (the phone keeps its document directory)', () => {
        const runtime = readFileSync(resolve(__dirname, '../../../core/meter/phoneMeterRuntime.ts'), 'utf8');
        expect(runtime).toMatch(/const files = Platform\.OS === 'web' \? createWebMeterFiles\(\) : createExpoMeterFiles\(\);/);
        expect(runtime).toMatch(/archiveObjectCache: Platform\.OS === 'web' \? createWebArchiveObjectCache\(\) : createExpoArchiveObjectCache\(\)/);
    });
});
