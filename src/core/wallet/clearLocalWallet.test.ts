/**
 * clearLocalWallet clears every local item even when one step fails, and touches nothing off the
 * device (no relay, cloud or passkey call is among its imports).
 *
 * RED control, recorded by hand 2026-12-05: with the try/catch around deleteWallet removed from
 * clearLocalWallet.ts, "never stops the rest" fails with `Error: deleteWallet failed` (the other two
 * tests pass); the file was restored byte-identical (cmp).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { calls, failing, step } = vi.hoisted(() => {
    const calls: string[] = [];
    const failing = new Set<string>();
    const step = (name: string) => async (..._args: unknown[]) => {
        calls.push(name);
        if (failing.has(name)) throw new Error(`${name} failed`);
    };
    return { calls, failing, step };
});

vi.mock('./WalletCreationService', () => ({ default: { getInstance: () => ({ deleteWallet: step('deleteWallet') }) } }));
vi.mock('../security/requireBiometric', () => ({ clearBiometricFallback: step('clearBiometricFallback') }));
vi.mock('expo-secure-store', () => ({ deleteItemAsync: async (key: string) => { calls.push(`secure:${key}`); if (failing.has('secure')) throw new Error('gone'); } }));
vi.mock('../../services/RelayAPIService', () => ({ default: { clearRelayCredentials: step('clearRelayCredentials') } }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { clear: step('asyncStorageClear') } }));
vi.mock('../../platform/wipeWebStorage', () => ({ wipeWebStorage: step('wipeWebStorage') }));

import { clearLocalWallet } from './clearLocalWallet';

const LAST_STEPS = ['clearRelayCredentials', 'asyncStorageClear', 'wipeWebStorage'];

beforeEach(() => { calls.length = 0; failing.clear(); vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

describe('clearLocalWallet', () => {
    it('runs every step in order', async () => {
        await clearLocalWallet();
        expect(calls[0]).toBe('deleteWallet');
        expect(calls[1]).toBe('clearBiometricFallback');
        expect(calls.filter((c) => c.startsWith('secure:'))).toHaveLength(6);
        expect(calls.slice(-3)).toEqual(LAST_STEPS);
    });

    it('a failed seed wipe, fallback clear, secure-store delete or credential clear never stops the rest', async () => {
        for (const name of ['deleteWallet', 'clearBiometricFallback', 'secure', 'clearRelayCredentials']) failing.add(name);
        await clearLocalWallet();
        expect(calls.slice(-2)).toEqual(['asyncStorageClear', 'wipeWebStorage']);
    });
});
