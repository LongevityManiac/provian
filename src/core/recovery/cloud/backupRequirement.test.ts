/**
 * no onboarding path finishes with a wallet that lacks a completed backup of
 * that wallet. The create path already could not (CloudBackupConfirm has no skip and precedes the
 * completion step); the recovery-phrase path completed onboarding and only raised a banner. It
 * now marks the wallet as owing a backup and routes it to the backup screen — again at every
 * unlock until the backup exists (a force-quit on the backup screen must not land in the app).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const store = new Map<string, string>();
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
    getItem: async (k: string) => store.get(k) ?? null,
    setItem: async (k: string, v: string) => { store.set(k, v); },
    removeItem: async (k: string) => { store.delete(k); },
} }));

import {
    BACKUP_REQUIRED_KEY,
    decideBackupGate,
    markBackupRequired,
    pendingBackupRequirement,
    resolveBackupGate,
    routeAfterRestore,
} from './backupRequirement';

const A = '0xAaAaaAAAaAaaAaAaAAAAAAAAAaAAAaaaAAaaaaAa';
const B = '0xbBbBBBbbBbBBbbbBbbbBbBBBBbbbbbBbBBbBbbBb';

describe('decideBackupGate', () => {
    it('nothing owed → app; owed and missing → backup; owed and unknown → backup (unknown = block)', () => {
        expect(decideBackupGate({ pendingAddress: null, currentAddress: A, hasBackup: false })).toEqual({ route: 'app', clearMark: false });
        expect(decideBackupGate({ pendingAddress: A.toLowerCase(), currentAddress: A, hasBackup: false })).toEqual({ route: 'backup', clearMark: false });
        expect(decideBackupGate({ pendingAddress: A.toLowerCase(), currentAddress: A, hasBackup: null })).toEqual({ route: 'backup', clearMark: false });
    });
    it('owed and backed up → app and the mark clears; a mark for a wallet no longer here clears', () => {
        expect(decideBackupGate({ pendingAddress: A.toLowerCase(), currentAddress: A, hasBackup: true })).toEqual({ route: 'app', clearMark: true });
        expect(decideBackupGate({ pendingAddress: A.toLowerCase(), currentAddress: B, hasBackup: false })).toEqual({ route: 'app', clearMark: true });
    });
});

describe('resolveBackupGate (persisted mark)', () => {
    beforeEach(() => store.clear());

    it('a restored wallet without a backup is routed to the backup screen at every unlock until it has one', async () => {
        await markBackupRequired(A);
        let backedUp = false;
        const hasBackup = vi.fn(async () => backedUp);
        expect(await resolveBackupGate(A, hasBackup)).toBe('backup');
        // "Force-quit" — the mark survives; the next unlock routes there again.
        expect(await pendingBackupRequirement()).toBe(A.toLowerCase());
        expect(await resolveBackupGate(A, hasBackup)).toBe('backup');
        backedUp = true;
        expect(await resolveBackupGate(A, hasBackup)).toBe('app');
        expect(store.has(BACKUP_REQUIRED_KEY)).toBe(false);
    });

    it('a failed check keeps the wallet on the backup screen', async () => {
        await markBackupRequired(A);
        expect(await resolveBackupGate(A, async () => { throw new Error('offline'); })).toBe('backup');
    });

    it('no mark: the app, without reading the cloud', async () => {
        const hasBackup = vi.fn(async () => false);
        expect(await resolveBackupGate(A, hasBackup)).toBe('app');
        expect(hasBackup).not.toHaveBeenCalled();
    });
});

describe('a restored wallet, by how its phrase arrived (routeAfterRestore)', () => {
    beforeEach(() => store.clear());

    it('typed: opens without asking for another backup; the typed phrase is its backup', async () => {
        await markBackupRequired(A);
        expect(await routeAfterRestore(A, 'typed', async () => false)).toBe('app');
        expect(await pendingBackupRequirement()).toBeNull();
        expect(store.get('@provian_phrase_backup_confirmed_v1')).toBe(A.toLowerCase());
    });

    it('passkey: opens through its passkey backup, never recorded as a confirmed phrase', async () => {
        await markBackupRequired(A);
        expect(await routeAfterRestore(A, 'passkey', async () => false)).toBe('app');
        expect(store.get('@provian_web_passkey_backup_v1')).toBe(A.toLowerCase());
        expect(store.has('@provian_phrase_backup_confirmed_v1')).toBe(false);
        // The passkey backup keeps counting at the next unlock.
        await markBackupRequired(A);
        expect(await resolveBackupGate(A, async () => false)).toBe('app');
    });

    it('handoff: no backup comes with a QR handoff; the wallet owes one until a backup exists', async () => {
        await markBackupRequired(A);
        expect(await routeAfterRestore(A, 'handoff', async () => false)).toBe('backup');
        expect(store.has('@provian_phrase_backup_confirmed_v1')).toBe(false);
        expect(store.has('@provian_web_passkey_backup_v1')).toBe(false);
        expect(await pendingBackupRequirement()).toBe(A.toLowerCase());
        expect(await routeAfterRestore(A, 'handoff', async () => true)).toBe('app');
    });

    it('a passkey backup recorded for another wallet does not count for this one', async () => {
        store.set('@provian_web_passkey_backup_v1', B.toLowerCase());
        await markBackupRequired(A);
        expect(await resolveBackupGate(A, async () => false)).toBe('backup');
    });
});

describe('the onboarding paths are wired to the gate', () => {
    const src = (p: string) => readFileSync(resolve(__dirname, '../../../', p), 'utf8');

    it('the phrase restore marks a wallet without a backup and routes through the gate', () => {
        const s = src('screens/Recovery/ImportRecoveryPhraseScreen.tsx');
        // , defect 3: the mark is written BEFORE onboarding completes and cleared
        // only on proof, so nothing between the two can land the wallet in the app without it.
        const mark = s.indexOf('await markBackupRequired(evmAddress);');
        const complete = s.indexOf("completeOnboarding('wallet');");
        expect(mark).toBeGreaterThan(-1);
        expect(mark).toBeLessThan(complete);
        expect(s).toMatch(/if \(backedUp\) await clearBackupRequired\(\)/);
        expect(s).toMatch(/routeAfterRestore\(evmAddress, restoreSource\.current, hasCloudBackup\)/);
        expect(s).toMatch(/name: 'CloudBackupConfirm', params: \{ requiredBeforeApp: true \}/);
    });

    it('a phrase handed in (passkey backup, phone QR) restores without ever drawing its words', () => {
        const s = src('screens/Recovery/ImportRecoveryPhraseScreen.tsx');
        const effect = s.slice(s.indexOf('const restoredOnce'), s.indexOf('void handleRestore(restoredMnemonic)'));
        expect(effect.length).toBeGreaterThan(0);
        // RED against the earlier screen, which filled the word boxes with the handed-in phrase.
        expect(effect).not.toMatch(/setWords\(/);
        expect(s).toMatch(/overwriteState\.kind === 'idle' && handedIn \?/);
        expect(s).toMatch(/testID="import-handed-in"/);
    });

    it('unlock routes a wallet that still owes its backup to the backup screen', () => {
        const s = src('screens/Security/WalletLockScreen.tsx');
        expect(s).toMatch(/resolveBackupGate\(/);
        expect(s).toMatch(/const gate = seedUnreadable \? 'restore' : backupGate === 'backup' \? 'backup' : termsGate;/);
        expect(s).toMatch(/landAfterUnlock\(navigation, gate,/);
        // …and the helper it calls opens the backup screen first for that gate.
        expect(src('navigation/afterUnlock.ts')).toMatch(/gate === 'backup'[\s\S]{0,120}name: 'CloudBackupConfirm', params: \{ requiredBeforeApp: true \}/);
    });

    it('neither backup screen asks to replace another wallet\'s backup, and each ends with this wallet backed up', () => {
        for (const file of ['screens/Onboarding/CloudBackupConfirmScreen.tsx', 'screens/Onboarding/CloudBackupConfirmScreen.web.tsx']) {
            const s = src(file);
            expect(s, file).not.toMatch(/replaceBackup|replaceExisting|keepExisting|webConfirm|CloudBackupBelongsToOtherWalletError/);
            expect(s, file).toMatch(/await createCloudBackup\(backupPin\)/);
            expect(s, file).toMatch(/clearBackupRequired\(\)/);
        }
    });
});

describe('web passkey backup registers an unregistered wallet inside its approval', () => {
    it('calls the approved registration after the backup is stored, with the backup approval', () => {
        const s = readFileSync(resolve(__dirname, '../../../', 'screens/Onboarding/CloudBackupConfirmScreen.web.tsx'), 'utf8');
        const approval = s.slice(s.indexOf("await withBiometricAction(t('webApp.backup.passkeyPrompt')"), s.indexOf('await finish();', s.indexOf("t('webApp.backup.passkeyPrompt')")));
        expect(approval.length).toBeGreaterThan(0);
        // After the backup is stored and recorded, never before it (a refusal must not fail the backup).
        expect(approval).toMatch(/await recordBackupMadeNow\(address\);[\s\S]*await registerWhileApproved\(\{/);
        // RED: registering without the approval cannot sign a new wallet's proof, so it would never register.
        expect(approval).toMatch(/register: \(\) => RelayAPIService\.ensureHumanWalletRegistered\(address, undefined, action\)/);
        expect(approval).toMatch(/approvalLive: \(\) => isBiometricActionValid\(action\)/);
    });
});
