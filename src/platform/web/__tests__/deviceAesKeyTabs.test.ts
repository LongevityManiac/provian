/**
 * This browser's own AES key (it seals every secure-store item) is created once even when two tabs
 * open the app at the same moment: both use the key that is actually stored, so nothing either
 * tab seals becomes unreadable when the other tab's key lands.
 *
 * Two module instances of the real webKv (two tabs) over one IndexedDB fake that keeps IndexedDB's
 * rules this code relies on: `add` of an existing key fails with ConstraintError (and only aborts
 * the transaction if the error is not handled), and every request completes asynchronously.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

type Handler = ((event: { preventDefault(): void; stopPropagation(): void }) => void) | null;

function fakeIndexedDb() {
    const data = new Map<string, unknown>();
    const later = (fn: () => void) => setTimeout(fn, 1);
    function transaction() {
        const tx = { oncomplete: null as (() => void) | null, onerror: null as (() => void) | null, onabort: null as (() => void) | null, error: null as Error | null };
        let pending = 0;
        let failed = false;
        const settle = () => { if (pending === 0) later(() => (failed ? tx.onabort?.() : tx.oncomplete?.())); };
        const request = (run: () => unknown) => {
            const req = { result: undefined as unknown, error: null as Error | null, onsuccess: null as (() => void) | null, onerror: null as Handler };
            pending += 1;
            later(() => {
                try {
                    req.result = run();
                    req.onsuccess?.();
                } catch (err) {
                    req.error = err as Error;
                    let prevented = false;
                    req.onerror?.({ preventDefault: () => { prevented = true; }, stopPropagation: () => undefined });
                    if (!prevented) { failed = true; tx.error = req.error; tx.onerror?.(); }
                }
                pending -= 1;
                settle();
            });
            return req;
        };
        const store = {
            get: (k: string) => request(() => data.get(k)),
            put: (v: unknown, k: string) => request(() => { data.set(k, v); return k; }),
            add: (v: unknown, k: string) => request(() => {
                if (data.has(k)) throw Object.assign(new Error('Key already exists'), { name: 'ConstraintError' });
                data.set(k, v);
                return k;
            }),
            delete: (k: string) => request(() => { data.delete(k); }),
            getAllKeys: () => request(() => [...data.keys()]),
        };
        return Object.assign(tx, { objectStore: () => store });
    }
    const db = { objectStoreNames: { contains: () => true }, createObjectStore: () => undefined, transaction };
    return {
        data,
        open: () => {
            const req = { result: db, error: null, onupgradeneeded: null as (() => void) | null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
            later(() => req.onsuccess?.());
            return req;
        },
    };
}

afterEach(() => {
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
    vi.resetModules();
});

async function tab() {
    vi.resetModules();
    return import('../webKv');
}

describe('the browser AES key, two tabs opening at once', () => {
    it('both tabs end up with the one stored key, and what one seals the other opens', async () => {
        const idb = fakeIndexedDb();
        (globalThis as { indexedDB?: unknown }).indexedDB = idb;
        const a = await tab();
        const b = await tab();
        // The second tab is slower to make its key: the first has already stored and used its own.
        const subtle = globalThis.crypto.subtle as unknown as { generateKey: (...args: unknown[]) => Promise<unknown> };
        const real = subtle.generateKey.bind(subtle);
        let calls = 0;
        const spy = vi.spyOn(subtle, 'generateKey').mockImplementation(async (...args: unknown[]) => {
            if (calls++ === 1) await new Promise((r) => setTimeout(r, 30));
            return real(...args);
        });
        const [keyA, keyB] = await Promise.all([a.deviceAesKey(), b.deviceAesKey()]);
        spy.mockRestore();
        expect(calls).toBe(2);
        const stored = idb.data.get(a.DEVICE_KEY_ID);
        expect(keyA).toBe(stored);
        expect(keyB).toBe(stored);
        const sealed = await a.seal(keyA, a.utf8('relay credential'));
        expect(b.fromUtf8(await b.open(keyB, sealed))).toBe('relay credential');
    });

    it('an existing key is used as it is, never replaced', async () => {
        const idb = fakeIndexedDb();
        (globalThis as { indexedDB?: unknown }).indexedDB = idb;
        const first = await (await tab()).deviceAesKey();
        const again = await (await tab()).deviceAesKey();
        expect(again).toBe(first);
    });
});
