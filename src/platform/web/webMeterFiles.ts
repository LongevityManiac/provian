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
import type { MeterTabLock } from '../../core/meter/phoneMeter';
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
    set: (key, value) => idbSet(key, value, { durability: 'strict' }),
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

/** The Web Locks API, as far as this module uses it (the browser's `navigator.locks`; a fake in tests). */
export interface BrowserLocks {
    request<T>(name: string, options: { mode: 'exclusive' }, callback: () => Promise<T>): Promise<T>;
}

function browserLocks(): BrowserLocks | null {
    try {
        const locks = typeof navigator === 'undefined' ? undefined : (navigator as { locks?: BrowserLocks }).locks;
        return locks && typeof locks.request === 'function' ? locks : null;
    } catch {
        return null;
    }
}

/** One in-page queue per lock name: the fallback where a browser has no Web Locks. */
const pageQueues = new Map<string, Promise<unknown>>();
function inPageExclusive<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prior = pageQueues.get(name) ?? Promise.resolve();
    const run = prior.then(fn, fn);
    pageQueues.set(name, run.catch(() => undefined));
    return run;
}

/**
 * Run `fn` while no other tab (or other caller in this tab) holds the lock `name`. Every tab of one
 * browser profile shares the lock, so a read-then-write inside `fn` cannot interleave with another
 * tab's. Without Web Locks, callers in this tab are still serialized.
 */
export function withBrowserLock<T>(name: string, fn: () => Promise<T>, locks: BrowserLocks | null = browserLocks()): Promise<T> {
    return locks ? locks.request(name, { mode: 'exclusive' }, fn) : inPageExclusive(name, fn);
}

/** Pulled Archive days in IndexedDB, bounded by count (the phone bounds its cache directory by size). */
export function createWebArchiveObjectCache(
    kv: WebTextKv = indexedDbTextKv,
    maxEntries = 64,
    locks: BrowserLocks | null = browserLocks(),
): ArchiveObjectCache {
    const root = 'archive_cache:';
    const orderKey = 'archive_cache_order';
    return {
        get: (key) => kv.get(root + archiveCacheFileName(key)),
        // The order list is read, changed and written back under one lock shared by every tab, so
        // two downloads never write over each other's list. Anything stored but missing from the list
        // (left by an older version, or a write that failed half-way) is counted as oldest, so the
        // bound holds over everything actually stored.
        put: (key, text) => withBrowserLock('provian-archive-cache', async () => {
            const name = archiveCacheFileName(key);
            await kv.set(root + name, text);
            let listed: string[] = [];
            try {
                const parsed = JSON.parse((await kv.get(orderKey)) ?? '[]') as unknown;
                listed = Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === 'string') : [];
            } catch { listed = []; }
            const stored = new Set((await kv.keysWithPrefix(root)).map((k) => k.slice(root.length)));
            const unlisted = [...stored].filter((n) => !listed.includes(n) && n !== name).sort();
            const order = [...new Set([...unlisted, ...listed.filter((n) => n !== name && stored.has(n)), name])];
            while (order.length > maxEntries) {
                const oldest = order.shift();
                if (oldest) await kv.delete(root + oldest);
            }
            await kv.set(orderKey, JSON.stringify(order));
        }, locks),
    };
}

/** Synchronous storage every tab of the profile shares (`localStorage` in the app). */
export interface SharedTabStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

export const METER_TAB_LOCK_NAME = 'provian-pe-meter';
export const METER_GENERATION_KEY = 'provian_meter_store_generation_v1';
export const METER_LEASE_KEY = 'provian_meter_tab_lease_v1';
const LEASE_TTL_MS = 15_000;
const LEASE_HEARTBEAT_MS = 5_000;
/** Never a stored generation: a tab holding it reloads at its next turn. */
const STALE = '\u0000stale';

export class MeterOtherTabActiveError extends Error {
    constructor() {
        super('meter_other_tab_active');
        this.name = 'MeterOtherTabActiveError';
    }
}

/**
 * The web PE store is one IndexedDB every tab of the browser profile shares, while each tab runs its
 * own meter with its own in-memory view of it (chain head, last chunk, batch position). This lock
 * makes the tabs take turns: meter work runs inside `exclusive`, one tab at a time, and a tab whose
 * view is out of date (another tab wrote the store since this tab last saw it) is told so on
 * entry and reloads before it reads or writes anything. Every write to the store (through the
 * files `trackWrites` returns) moves a shared generation marker, which is how a tab knows.
 *
 * Without Web Locks (no browser the app supports, but never assumed), the first tab to run the
 * meter holds a lease it renews while open; any other tab's meter work is refused
 * (`meter_other_tab_active`) rather than allowed to write over the first tab's. Its records stay
 * in the shared activity history and are filed by the tab that holds the lease.
 */
export function createWebMeterTabLock(options: {
    readonly storage?: SharedTabStorage;
    readonly locks?: BrowserLocks | null;
    readonly now?: () => number;
    readonly tabId?: string;
    readonly setInterval?: (fn: () => void, ms: number) => unknown;
} = {}): MeterTabLock & { trackWrites(files: MeterFiles): MeterFiles } {
    const storage: SharedTabStorage = options.storage ?? globalThis.localStorage;
    const locks = options.locks === undefined ? browserLocks() : options.locks;
    const now = options.now ?? Date.now;
    const tabId = options.tabId ?? `tab_${Math.random().toString(36).slice(2)}${now().toString(36)}`;
    let counter = 0;
    let lastSeen: string | null = read(METER_GENERATION_KEY);
    let heartbeat: unknown = null;

    function read(key: string): string | null {
        try { return storage.getItem(key); } catch { return null; }
    }
    function bump(): void {
        counter += 1;
        const gen = `${tabId}:${counter}`;
        try {
            storage.setItem(METER_GENERATION_KEY, gen);
            lastSeen = gen;
        } catch {
            // Unwritable shared storage: leave lastSeen behind so this tab reloads before its next turn.
            lastSeen = null;
        }
    }
    function holdLease(): boolean {
        const raw = read(METER_LEASE_KEY);
        let lease: { tab?: string; until?: number } | null = null;
        try { lease = raw ? JSON.parse(raw) as { tab?: string; until?: number } : null; } catch { lease = null; }
        const free = !lease || lease.tab === tabId || typeof lease.until !== 'number' || lease.until < now();
        if (!free) return false;
        storage.setItem(METER_LEASE_KEY, JSON.stringify({ tab: tabId, until: now() + LEASE_TTL_MS }));
        if (heartbeat === null) {
            const every = options.setInterval ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
            heartbeat = every(() => {
                try {
                    const current = JSON.parse(read(METER_LEASE_KEY) ?? 'null') as { tab?: string } | null;
                    if (current?.tab === tabId) storage.setItem(METER_LEASE_KEY, JSON.stringify({ tab: tabId, until: now() + LEASE_TTL_MS }));
                } catch { /* the next section re-takes or refuses */ }
            }, LEASE_HEARTBEAT_MS);
        }
        // A second tab that wrote at the same moment: whichever write landed holds it.
        try { return (JSON.parse(read(METER_LEASE_KEY) ?? 'null') as { tab?: string } | null)?.tab === tabId; } catch { return false; }
    }

    const enter = async <T>(fn: (changedElsewhere: boolean) => Promise<T>): Promise<T> => {
        const current = read(METER_GENERATION_KEY);
        const changed = current !== lastSeen;
        lastSeen = current;
        try {
            return await fn(changed);
        } catch (err) {
            // A turn that failed (a reload that did not finish, a write that half-landed) leaves this
            // tab's view in doubt: its next turn reloads first.
            lastSeen = STALE;
            throw err;
        }
    };

    return {
        exclusive<T>(fn: (changedElsewhere: boolean) => Promise<T>): Promise<T> {
            if (locks) return locks.request(METER_TAB_LOCK_NAME, { mode: 'exclusive' }, () => enter(fn));
            return inPageExclusive(METER_TAB_LOCK_NAME, async () => {
                if (!holdLease()) throw new MeterOtherTabActiveError();
                return enter(fn);
            });
        },
        isCurrent(): boolean {
            return read(METER_GENERATION_KEY) === lastSeen;
        },
        trackWrites(files: MeterFiles): MeterFiles {
            return {
                read: (path) => files.read(path),
                list: (dir) => files.list(dir),
                async writeAtomic(path, text) {
                    await files.writeAtomic(path, text);
                    bump();
                },
                async removeTransient(path) {
                    await files.removeTransient(path);
                    bump();
                },
            };
        },
    };
}
