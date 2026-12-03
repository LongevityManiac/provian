/**
 * The cloud restore screen's first answer: signed out of Drive → sign in first (Android and the
 * web app alike); a read that fails → "couldn't read", with retry, never "No backup found" beside
 * "Create new wallet"; only a read that succeeded and found nothing → not found.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkCloudRestore } from './cloudRestoreCheck';

const entry = { key: 'provian_cloud_backup_v2', walletAddress: '0x' + 'ab'.repeat(20) };
const source = (over: Partial<Parameters<typeof checkCloudRestore>[0]> = {}) => ({
    usesDrive: true,
    isSignedIn: async () => true,
    listBackups: async () => ({ entries: [entry] }),
    ...over,
});

describe('what the cloud restore screen shows first', () => {
    it('RED: a Drive read that fails is read_failed, never not_found', async () => {
        const failing = source({ listBackups: async () => { throw new Error('Drive list failed: unable to create new instance of class c7.a because it is abstract'); } });
        await expect(checkCloudRestore(failing)).resolves.toEqual({ kind: 'read_failed', reason: expect.stringContaining('Drive list failed') });
        const signInCheckFails = source({ isSignedIn: async () => { throw new Error('play services unavailable'); } });
        await expect(checkCloudRestore(signInCheckFails)).resolves.toMatchObject({ kind: 'read_failed' });
    });

    it('signed out of Drive asks for the sign-in before reading anything', async () => {
        let listed = 0;
        const signedOut = source({ isSignedIn: async () => false, listBackups: async () => { listed += 1; return { entries: [] }; } });
        await expect(checkCloudRestore(signedOut)).resolves.toEqual({ kind: 'sign_in_required' });
        expect(listed).toBe(0);
        // iCloud Keychain has no sign-in step.
        await expect(checkCloudRestore(source({ usesDrive: false, isSignedIn: async () => false }))).resolves.toMatchObject({ kind: 'found' });
    });

    it('a read that succeeded: found, or not found when the account holds nothing', async () => {
        await expect(checkCloudRestore(source())).resolves.toEqual({ kind: 'found', entries: [entry] });
        await expect(checkCloudRestore(source({ listBackups: async () => ({ entries: [] }) }))).resolves.toEqual({ kind: 'not_found' });
    });

    it('the screen uses it, signs in to Drive on the web as on Android, and offers retry and another account', () => {
        const screen = readFileSync(resolve(__dirname, '../../../screens/Recovery/CloudRecoveryScreen.tsx'), 'utf8');
        expect(screen).toContain("const USES_DRIVE = Platform.OS === 'android' || Platform.OS === 'web';");
        expect(screen).toContain('checkCloudRestore({ usesDrive: USES_DRIVE, isSignedIn: isSyncAvailable, listBackups: listCloudBackups })');
        expect(screen).not.toMatch(/catch \(err\) \{\s*setState\('not_found'\)/);
        expect(screen).toContain("{(USES_DRIVE || state === 'read_failed') && (");
        expect(screen).toContain("t('cloudRecovery.useAnotherGoogleAccount')");
        // "Create new wallet" only beside a backup that is really not there.
        expect(screen).toMatch(/\{state === 'not_found' && \(\s*<ActionTouchable style=\{styles\.secondaryButton\} onPress=\{handleCreateNew\}/);
    });
});
