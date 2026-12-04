/**
 * A passkey backup made in the web app shows as the wallet's last backup, as a Drive backup does.
 * (Backup & Recovery read "Last backup: Never" right after one.)
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it, vi } from 'vitest';

const hmac = vi.hoisted(() => ({ store: new Map<string, unknown>() }));
vi.mock('../../../core/security/hmacAsyncStorage', () => ({
    setItemHmac: async (k: string, v: unknown) => { hmac.store.set(k, v); },
    getItemHmac: async (k: string) => hmac.store.get(k) ?? null,
}));

const SRC = resolve(__dirname, '../../..');

describe('the last backup after a web passkey backup', () => {
    it('RED: the passkey backup records the time right after it is stored', () => {
        const screen = readFileSync(resolve(SRC, 'screens/Onboarding/CloudBackupConfirmScreen.web.tsx'), 'utf8');
        const stored = screen.indexOf('await makePasskeyBackup(');
        const recorded = screen.indexOf('await recordBackupMadeNow();', stored);
        expect(stored).toBeGreaterThan(-1);
        expect(recorded).toBeGreaterThan(stored);
        // Inside the same step that stores it: a backup that failed records nothing.
        expect(screen.slice(stored, recorded)).not.toMatch(/catch \(/);
    });

    it('recordBackupMadeNow writes the time Backup & Recovery reads', async () => {
        const { recordBackupMadeNow } = await import('../../../core/recovery/cloud/CloudBackupV2');
        const before = Date.now();
        await recordBackupMadeNow();
        const at = hmac.store.get('@provian_last_cloud_backup_at');
        expect(typeof at).toBe('string');
        expect(Date.parse(at as string)).toBeGreaterThanOrEqual(before - 1000);
        const settings = readFileSync(resolve(SRC, 'screens/Settings/BackupAndRecoveryScreen.tsx'), 'utf8');
        expect(settings).toContain("getItemHmac<string>('@provian_last_cloud_backup_at')");
    });
});
