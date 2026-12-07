/**
 * The local wipe in a browser (Delete All Data, Remove from browser) keeps the owner's PEs, as the
 * phone does: the PE store's IndexedDB records and this browser's identity in the PE chain (the device
 * key that signs it, and the browser key that seals that device key) survive; the vault, every other
 * secure-store item, every other IndexedDB record and the app settings go. A wipe IndexedDB refuses
 * is reported, never assumed.
 *
 * Runs the real wipeWebStorage.web.ts, secureStoreWeb.ts and webKv.ts over a fake localStorage and a
 * fake IndexedDB; the settings clear is the web AsyncStorage's own (it clears all of localStorage).
 *
 * RED control, recorded by hand 2026-12-05 against `git show HEAD:src/platform/wipeWebStorage.web.ts`
 * (HEAD's clearAllWebSecureStoreItems / idbClearAll): "keeps the PE store and the device identity"
 * fails (HEAD erased both), and "a refused IndexedDB wipe is reported" fails (HEAD swallowed it).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class MemoryStorage {
    map = new Map<string, string>();
    get length(): number { return this.map.size; }
    key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
    getItem(k: string): string | null { return this.map.has(k) ? this.map.get(k)! : null; }
    setItem(k: string, v: string): void { this.map.set(k, String(v)); }
    removeItem(k: string): void { this.map.delete(k); }
    clear(): void { this.map.clear(); }
}

function fakeIndexedDb(data: Map<string, unknown>, opts: { refuseWrites: boolean }) {
    const later = (fn: () => void) => setTimeout(fn, 0);
    const transaction = (_store: string, mode: string) => {
        const tx = { oncomplete: null as (() => void) | null, onerror: null as (() => void) | null, onabort: null as (() => void) | null, error: null as Error | null };
        const store = {
            getAllKeys: () => { const req = { result: [...data.keys()] }; later(() => tx.oncomplete?.()); return req; },
            delete: (k: string) => { if (!(mode === 'readwrite' && opts.refuseWrites)) data.delete(k); return {}; },
        };
        if (mode === 'readwrite') later(() => { if (opts.refuseWrites) { tx.error = new Error('QuotaExceededError'); tx.onabort?.(); } else tx.oncomplete?.(); });
        return Object.assign(tx, { objectStore: () => store });
    };
    const db = { objectStoreNames: { contains: () => true }, createObjectStore: () => undefined, transaction };
    return { open: () => { const req = { result: db, onupgradeneeded: null, onsuccess: null as (() => void) | null, onerror: null }; later(() => req.onsuccess?.()); return req; } };
}

vi.mock('../googleDriveWeb', () => ({ signOut: () => undefined }));

const local = new MemoryStorage();
const idb = new Map<string, unknown>();
const idbOpts = { refuseWrites: false };

beforeEach(() => {
    vi.resetModules();
    local.clear();
    idb.clear();
    idbOpts.refuseWrites = false;
    vi.stubGlobal('window', { localStorage: local });
    (globalThis as { indexedDB?: unknown }).indexedDB = fakeIndexedDb(idb, idbOpts);
    // What a browser holds with a wallet in it.
    local.setItem('provian_web_vault_v1', '{"v":1}');
    local.setItem('provian_seed:slot', 'sealed seed');
    local.setItem('provian_ss:provian_relay_session', 'sealed credentials');
    local.setItem('provian_ss:provian_web_p256_provian_pe_attestation', 'sealed device key');
    local.setItem('provian_ss:provian_device_id', 'sealed device id');
    local.setItem('provian-wallet-storage', '{"address":"0x1"}');
    idb.set('meter:pe_meter/chunks/000000.json', '{"pe":1}');
    idb.set('meter:pe_meter/head.json', '{"seq":1}');
    idb.set('device-aes-key-v1', { key: 'non-extractable' });
    idb.set('archive_cache_order', '[]');
    idb.set('something-else', 1);
});
afterEach(() => { vi.unstubAllGlobals(); delete (globalThis as { indexedDB?: unknown }).indexedDB; });

async function wipe(): Promise<void> {
    const { captureKeptWebItems, wipeWebStorage } = await import('../../wipeWebStorage.web');
    const restore = captureKeptWebItems();
    local.clear(); // the web AsyncStorage.clear()
    restore();
    await wipeWebStorage();
}

describe('the browser part of the local wipe', () => {
    it('keeps the PE store and the device identity; removes the vault, the other secure items, the settings and other records', async () => {
        await wipe();
        expect([...local.map.keys()].sort()).toEqual(['provian_ss:provian_device_id', 'provian_ss:provian_web_p256_provian_pe_attestation']);
        expect([...idb.keys()].sort()).toEqual(['device-aes-key-v1', 'meter:pe_meter/chunks/000000.json', 'meter:pe_meter/head.json']);
    });

    it('a refused IndexedDB wipe is reported', async () => {
        idbOpts.refuseWrites = true;
        await expect(wipe()).rejects.toThrow();
    });
});
