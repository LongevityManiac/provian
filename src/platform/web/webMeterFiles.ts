/**
 * The web app's home for the PE store and the pulled-Archive cache: this browser profile's
 * IndexedDB, where the phone uses its document and cache directories.
 *
 * A browser has no document directory, so without this the web wallet kept no PEs at all: its
 * "wallet created" record and every later act had nowhere to be filed, and nothing reached the
 * daily batch. One IndexedDB `put` replaces a value whole, so every write is atomic as the store
 * requires. Records are never removed here; only the store's transient files are. The browser is
 * asked to keep this storage (not evict it under pressure) the first time anything is written.
 */
import type { MeterFiles } from '../../core/meter/meterFiles';
import { isTransientPath } from '../../core/meter/meterFiles';
import type { ArchiveObjectCache } from '../../core/meter/archiveObjectCache';
import { archiveCacheFileName } from '../../core/meter/archiveObjectCache';
import { idbDelete, idbGet, idbKeysWithPrefix, idbSet } from './webKv';

/** The few storage operations the web store needs; IndexedDB in the app, a Map in tests. */
export interface WebTextKv {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    keysWithPrefix(prefix: string): Promise<string[]>;
}

export const indexedDbTextKv: WebTextKv = {
    get: async (key) => {
        const value = await idbGet<unknown>(key);
        return typeof value === 'string' ? value : null;
    },
    set: (key, value) => idbSet(key, value),
    delete: (key) => idbDelete(key),
    keysWithPrefix: (prefix) => idbKeysWithPrefix(prefix),
};

let persistAsked = false;
function askToPersist(): void {
    if (persistAsked) return;
    persistAsked = true;
    try {
        const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
        void storage?.persist?.().catch(() => false);
    } catch {
        // Some browsers have no storage manager; the data still lives in IndexedDB.
    }
}

export function createWebMeterFiles(kv: WebTextKv = indexedDbTextKv, rootName = 'pe_meter'): MeterFiles {
    const root = `meter:${rootName}/`;
    return {
        read: (path) => kv.get(root + path),
        async writeAtomic(path, text) {
            askToPersist();
            await kv.set(root + path, text);
        },
        async list(dir) {
            const prefix = root + (dir === '' || dir.endsWith('/') ? dir : dir + '/');
            const names = new Set<string>();
            for (const key of await kv.keysWithPrefix(prefix)) {
                const rest = key.slice(prefix.length);
                if (rest.length === 0) continue;
                // Like a directory listing: a nested path shows as its first segment.
                names.add(rest.includes('/') ? rest.slice(0, rest.indexOf('/')) : rest);
            }
            return [...names].sort();
        },
        async removeTransient(path) {
            if (!isTransientPath(path)) throw new Error(`meter_files_refuse_remove:${path}`);
            await kv.delete(root + path);
        },
    };
}

/** Pulled Archive days in IndexedDB, bounded by count (the phone bounds its cache directory by size). */
export function createWebArchiveObjectCache(kv: WebTextKv = indexedDbTextKv, maxEntries = 64): ArchiveObjectCache {
    const root = 'archive_cache:';
    const orderKey = 'archive_cache_order';
    return {
        get: (key) => kv.get(root + archiveCacheFileName(key)),
        async put(key, text) {
            const name = archiveCacheFileName(key);
            await kv.set(root + name, text);
            let order: string[] = [];
            try { order = JSON.parse((await kv.get(orderKey)) ?? '[]') as string[]; } catch { order = []; }
            order = [...order.filter((n) => n !== name), name];
            while (order.length > maxEntries) {
                const oldest = order.shift();
                if (oldest) await kv.delete(root + oldest);
            }
            await kv.set(orderKey, JSON.stringify(order));
        },
    };
}
