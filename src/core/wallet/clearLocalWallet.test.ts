/**
 * clearLocalWallet: the shared local wipe (Delete All Data, Remove from browser).
 *  - the PE meter is stopped before anything is cleared;
 *  - the app store is reset to a fresh install's values and the cached HMAC key is forgotten, so
 *    nothing of the old wallet is written back after the clear;
 *  - every step runs even when an earlier one fails, and a failed step is REPORTED (the wipe
 *    rejects with LocalWipeIncompleteError naming it), never passed over as success;
 *  - in a browser the kept items (the device's identity in the PE chain) are put back after the
 *    settings clear.
 *
 * The real walletStore and hmacAsyncStorage modules run here (only storage is faked), so a store
 * reset that misses a persisted field, or an HMAC key that stays cached, fails these tests.
 *
 * RED controls, recorded by hand 2026-12-05 against `git show HEAD:src/core/wallet/clearLocalWallet.ts`:
 * "reports a failed step" fails (HEAD resolves), "the old wallet's queue and signing preferences are
 * not persisted again" fails (HEAD leaves transactionQueue and walletConnectGovernance), "the HMAC key"
 * fails (HEAD keeps the deleted key cached), and "the meter is stopped first" fails (HEAD never stops it).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
    const calls: string[] = [];
    const failing = new Set<string>();
    const storage = new Map<string, string>();
    const secure = new Map<string, string>();
    const step = (name: string) => async (..._args: unknown[]) => {
        calls.push(name);
        if (failing.has(name)) throw new Error(`${name} failed`);
    };
    return { calls, failing, storage, secure, step };
});

vi.mock('./WalletCreationService', () => ({ default: { getInstance: () => ({ deleteWallet: h.step('deleteWallet') }) } }));
vi.mock('../security/requireBiometric', () => ({ clearBiometricFallback: h.step('clearBiometricFallback') }));
vi.mock('expo-secure-store', () => ({
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
    getItemAsync: async (key: string) => h.secure.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { h.secure.set(key, value); },
    deleteItemAsync: async (key: string) => {
        h.calls.push(`secure:${key}`);
        if (h.failing.has('secure')) throw new Error('gone');
        h.secure.delete(key);
    },
}));
vi.mock('../../services/RelayAPIService', () => ({ default: { clearRelayCredentials: h.step('clearRelayCredentials') } }));
vi.mock('../receipts/receiptStore', () => ({ receiptStore: () => ({ clear: h.step('clearReceipts') }) }));
vi.mock('../meter/phoneMeterRuntime', () => ({ disposeMeterForWipe: h.step('disposeMeter') }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
    getItem: async (k: string) => h.storage.get(k) ?? null,
    setItem: async (k: string, v: string) => { h.storage.set(k, v); },
    removeItem: async (k: string) => { h.storage.delete(k); },
    clear: async () => {
        h.calls.push('asyncStorageClear');
        if (h.failing.has('asyncStorageClear')) throw new Error('clear refused');
        h.storage.clear();
    },
} }));
vi.mock('../../platform/wipeWebStorage', () => ({
    captureKeptWebItems: () => { h.calls.push('captureKept'); return () => { h.calls.push('restoreKept'); }; },
    wipeWebStorage: h.step('wipeWebStorage'),
}));

import { clearLocalWallet, LocalWipeIncompleteError } from './clearLocalWallet';
import { useWalletStore } from '../../store/walletStore';
import { getItemHmac, setItemHmac } from '../security/hmacAsyncStorage';

beforeEach(() => {
    h.calls.length = 0;
    h.failing.clear();
    h.storage.clear();
    h.secure.clear();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('clearLocalWallet', () => {
    it('the meter is stopped first; the kept browser items are captured before the settings clear and put back after', async () => {
        await clearLocalWallet();
        expect(h.calls[0]).toBe('disposeMeter');
        expect(h.calls[1]).toBe('deleteWallet');
        expect(h.calls.filter((c) => c.startsWith('secure:'))).toHaveLength(6);
        expect(h.calls).toContain('clearReceipts');
        expect(h.calls.slice(-5)).toEqual(['clearRelayCredentials', 'captureKept', 'asyncStorageClear', 'restoreKept', 'wipeWebStorage']);
    });

    it('reports a failed step after running every other step', async () => {
        for (const name of ['deleteWallet', 'clearBiometricFallback', 'secure', 'clearReceipts', 'clearRelayCredentials', 'wipeWebStorage']) h.failing.add(name);
        const result = await clearLocalWallet().then(() => null, (err: unknown) => err);
        expect(result).toBeInstanceOf(LocalWipeIncompleteError);
        expect((result as LocalWipeIncompleteError).failedSteps).toEqual(expect.arrayContaining(['seed', 'biometricFallback', 'receipts', 'relayCredentials', 'browserStorage']));
        // Nothing after the failures was skipped.
        expect(h.calls.slice(-4)).toEqual(['captureKept', 'asyncStorageClear', 'restoreKept', 'wipeWebStorage']);
    });

    it('a refused settings clear is reported too', async () => {
        h.failing.add('asyncStorageClear');
        await expect(clearLocalWallet()).rejects.toThrow(/appSettings/);
    });

    it('the old wallet\'s queue and signing preferences are not persisted again', async () => {
        const fresh = useWalletStore.getState().walletConnectGovernance;
        useWalletStore.setState({
            address: '0x1111111111111111111111111111111111111111',
            onboardingComplete: true,
            transactionQueue: [{ id: 'old' } as never],
            walletConnectGovernance: { ...fresh, changedByOldWallet: true } as never,
            blocksCount: 7,
            isLockdownActive: true,
        });
        await clearLocalWallet();
        const state = useWalletStore.getState();
        expect(state.address).toBe('');
        expect(state.onboardingComplete).toBe(false);
        expect(state.transactionQueue).toEqual([]);
        expect(state.walletConnectGovernance).toEqual(fresh);
        expect(state.blocksCount).toBe(0);
        expect(state.isLockdownActive).toBe(false);
    });

    it('the HMAC key: a setting written after the wipe is signed with the new key, so it verifies after a restart', async () => {
        await setItemHmac('@probe', 'old wallet');
        await clearLocalWallet();
        // The new wallet writes a signed setting in the same run.
        await setItemHmac('@probe', 'new wallet');
        // "Restart": the cache is gone; the key is read from the secure store again.
        const { _resetHmacKeyCacheForTests } = await import('../security/hmacAsyncStorage');
        _resetHmacKeyCacheForTests();
        expect(await getItemHmac<string>('@probe')).toBe('new wallet');
    });
});
