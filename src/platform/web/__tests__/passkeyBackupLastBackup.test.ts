/**
 * "Last backup" belongs to the wallet it was made for. A backup made of wallet A (a Drive backup, or
 * the web app's passkey backup) shows as A's last backup; wallet B on the same device never shows
 * A's date. A time recorded before backups were recorded per wallet names no wallet and comes back
 * marked `legacy`, for the screen to show only with its own proof that this wallet is backed up.
 *
 * Runs the real CloudBackupV2 timestamp writer and reader over a real HMAC-signed store (only the
 * device storage is faked).
 *
 * RED control, recorded by hand 2026-12-05 against `git show HEAD:src/core/recovery/cloud/CloudBackupV2.ts`:
 * HEAD has no per-wallet reader (lastBackupFor is undefined) and its writer stores one device-wide
 * time, so "wallet B never shows wallet A's date" fails.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({ storage: new Map<string, string>(), secure: new Map<string, string>() }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
    getItem: async (k: string) => fx.storage.get(k) ?? null,
    setItem: async (k: string, v: string) => { fx.storage.set(k, v); },
    removeItem: async (k: string) => { fx.storage.delete(k); },
} }));
vi.mock('expo-secure-store', () => ({
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
    getItemAsync: async (k: string) => fx.secure.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => { fx.secure.set(k, v); },
    deleteItemAsync: async (k: string) => { fx.secure.delete(k); },
}));
vi.mock('../../../core/wallet/SeedManager', () => ({ default: { getBackupIdentityAddress: async () => null } }));

const { recordBackupMadeNow, lastBackupFor } = await import('../../../core/recovery/cloud/CloudBackupV2');
const { setItemHmac } = await import('../../../core/security/hmacAsyncStorage');

const A = '0xAaAaaAAAaAaaAaAaAAAAAAAAAaAAAaaaAAaaaaAa';
const B = '0xbBbBBBbbBbBBbbbBbbbBbBBBBbbbbbBbBBbBbbBb';

beforeEach(() => { fx.storage.clear(); });

describe('the last backup, per wallet', () => {
    it('a backup of wallet A shows as A\'s last backup, just made', async () => {
        const before = Date.now();
        await recordBackupMadeNow(A);
        const last = await lastBackupFor(A);
        expect(last.legacy).toBe(false);
        expect(Date.parse(last.at!)).toBeGreaterThanOrEqual(before - 1000);
        // Case does not matter: the same wallet.
        expect((await lastBackupFor(A.toLowerCase())).at).toBe(last.at);
    });

    it('RED: wallet B never shows wallet A\'s date', async () => {
        await recordBackupMadeNow(A);
        expect(await lastBackupFor(B)).toEqual({ at: null, legacy: false });
    });

    it('nothing recorded is "never"', async () => {
        expect(await lastBackupFor(A)).toEqual({ at: null, legacy: false });
    });

    it('a device-wide time from before backups were recorded per wallet comes back marked legacy', async () => {
        await setItemHmac('@provian_last_cloud_backup_at', '2026-11-01T00:00:00.000Z');
        expect(await lastBackupFor(B)).toEqual({ at: '2026-11-01T00:00:00.000Z', legacy: true });
    });
});
