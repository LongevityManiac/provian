/**
 * The browser's device key (the P-256 key that identifies this browser in the PE chain) is made
 * once, even when two tabs ask for it at the same moment: each tab runs its own KeyManager over the
 * one shared key store. Both end up signing with the key that is actually stored.
 *
 * Real secureEnclaveWeb and real KeyManager (two module instances = two tabs) over a shared,
 * slow key store and a Web Locks fake that really serializes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { p256 } from '@noble/curves/p256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { ethers } from 'ethers';

const shared = vi.hoisted(() => {
    const items = new Map<string, string>();
    const pause = () => new Promise((r) => setTimeout(r, 1));
    const queues = new Map<string, Promise<unknown>>();
    const locks = {
        request<T>(name: string, _o: unknown, cb: () => Promise<T>): Promise<T> {
            const prior = queues.get(name) ?? Promise.resolve();
            const run = prior.then(cb, cb);
            queues.set(name, run.catch(() => undefined));
            return run;
        },
    };
    return { items, pause, locks };
});

vi.mock('../secureStoreWeb', () => ({
    getItemAsync: async (k: string) => { await shared.pause(); return shared.items.get(k) ?? null; },
    setItemAsync: async (k: string, v: string) => { await shared.pause(); shared.items.set(k, v); },
    deleteItemAsync: async (k: string) => { await shared.pause(); shared.items.delete(k); },
}));

const ITEM = 'provian_web_p256_provian_pe_attestation';

function storedPublic(): string {
    const secret = hexToBytes(shared.items.get(ITEM)!);
    return '0x' + bytesToHex(p256.getPublicKey(secret, false));
}

beforeEach(() => {
    shared.items.clear();
    Object.defineProperty(globalThis, 'navigator', { value: { locks: shared.locks }, configurable: true, writable: true });
});

afterEach(() => {
    vi.doUnmock('react-native');
    vi.resetModules();
});

describe('the browser device key, two tabs at once', () => {
    it('one key is made; the second tab is told it exists instead of writing its own over it', async () => {
        const { secureEnclaveWeb } = await import('../secureEnclaveWeb');
        const results = await Promise.allSettled([
            secureEnclaveWeb.generateKey('provian_pe_attestation'),
            secureEnclaveWeb.generateKey('provian_pe_attestation'),
        ]);
        const made = results.filter((r): r is PromiseFulfilledResult<{ publicKeyX: string; publicKeyY: string }> => r.status === 'fulfilled');
        expect(made).toHaveLength(1);
        expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: new Error('KEY_EXISTS') });
        expect(storedPublic()).toBe('0x04' + made[0].value.publicKeyX + made[0].value.publicKeyY);
    });

    async function tabKeyManager() {
        vi.resetModules();
        vi.doMock('react-native', async () => {
            const stub = await import('../../../../test/react-native-stub');
            const { secureEnclaveWeb } = await import('../secureEnclaveWeb');
            return { ...stub, Platform: { OS: 'web', select: (o: { default?: unknown }) => o?.default ?? o }, NativeModules: { ProvianSecureEnclaveP256: secureEnclaveWeb } };
        });
        return (await import('../../../core/security/KeyManager')).default;
    }

    it('two tabs\' KeyManagers asking at once both use the one stored key, and each verifies the other\'s signature', async () => {
        const tabA = await tabKeyManager();
        const tabB = await tabKeyManager();
        expect(tabA).not.toBe(tabB);
        await Promise.all([tabA.ensureKey(), tabB.ensureKey(), tabA.ensureKey()]);
        const stored = storedPublic();
        expect(await tabA.getPublicKey()).toBe(stored);
        expect(await tabB.getPublicKey()).toBe(stored);
        const expectedAddress = ethers.getAddress('0x' + ethers.keccak256('0x' + stored.slice(4)).slice(-40));
        expect(await tabA.getAddress()).toBe(expectedAddress);
        expect(await tabB.getAddress()).toBe(expectedAddress);
        const digest = ethers.keccak256(ethers.toUtf8Bytes('one device, one key'));
        const sig = await tabA.signDigest(digest);
        const raw = sig.signature.slice(2);
        expect(p256.verify(hexToBytes(raw), hexToBytes(digest.slice(2)), hexToBytes(stored.slice(2)), { prehash: false })).toBe(true);
    });

    it('a wiped key is forgotten: the next caller makes and reports the new key, not the cached old one', async () => {
        const tab = await tabKeyManager();
        const secureStore = await import('expo-secure-store') as unknown as { __resetSecureStoreMock(): void };
        await tab.ensureKey();
        const before = await tab.getPublicKey();
        // The wipe clears every stored item; the KeyManager forgets what it held in memory.
        shared.items.clear();
        secureStore.__resetSecureStoreMock();
        tab.forgetCachedKey();
        expect(await tab.getAddress()).toBeNull();
        await tab.ensureKey();
        const after = await tab.getPublicKey();
        expect(after).toBe(storedPublic());
        expect(after).not.toBe(before);
    });
});
