import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as LocalAuthentication from 'expo-local-authentication';
import { hexToBytes, randomBytes } from '@noble/hashes/utils';
import { withBiometricAction, assertBiometricAction, type BiometricAction } from '../../security/biometricAction';
const { memory, lifecycle, wallet, receipt } = vi.hoisted(() => ({
    memory: new Map<string,string>(), lifecycle: { state: 'active', listeners: new Set<(state: string) => void>() },
    wallet: { address: '0x' + '11'.repeat(20), isAuthenticated: false, termsAcceptedVersion: '', privacyAcceptedVersion: '' },
    receipt: { needsCredential: vi.fn(async () => true), install: vi.fn(async () => undefined), receive: vi.fn(async () => 0) },
}));
vi.mock('expo-modules-core', async importOriginal => ({
    ...(await importOriginal<typeof import('expo-modules-core')>()),
    requireOptionalNativeModule: (name: string) => name === 'ProvianMailboxBackground' ? receipt : null,
}));
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, NativeModules: {}, AppState: {
    get currentState() { return lifecycle.state; },
    addEventListener: (_event: string, listener: (state: string) => void) => { lifecycle.listeners.add(listener); return { remove: () => lifecycle.listeners.delete(listener) }; },
} }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
    getItem: vi.fn(async k => memory.get(k) ?? null), setItem: vi.fn(async (k,v) => { memory.set(k,v); }),
    removeItem: vi.fn(async k => { memory.delete(k); }),
} }));
vi.mock('../../wallet/SeedManager', () => ({ default: { getMnemonic: vi.fn(async (action) => {
    assertBiometricAction(action); return 'legal winner thank year wave sausage worth useful legal winner thank yellow';
}) } }));
vi.mock('../../recovery/cloud/CloudBackupV2', () => ({ hasCloudBackup: vi.fn(async () => false) }));
vi.mock('../../recovery/cloud/ProvianCloudKeychainSync', () => ({ retrieveSynced: vi.fn(async () => null) }));
vi.mock('../../provenance/ProvenanceEnvelopeManager', () => ({ default: {
    verifyAllPESignatures: vi.fn(async () => ({ tamperedIds: [], missingSignatureIds: [], unverifiableIds: [] })),
    retryDeferredEnvelopes: vi.fn(async () => 0),
} }));
vi.mock('../../../services/NotificationService', () => ({ default: { getBackendUrl: async () => 'https://relay.test', getPushToken: async () => null } }));
vi.mock('../../network/apiFetch', () => ({ apiFetch: vi.fn(), default: vi.fn() }));
vi.mock('../../../store/walletStore', () => ({ useWalletStore: { getState: () => wallet } }));
import SeedManager from '../../wallet/SeedManager';
import PECloudSync from '../../provenance/PECloudSync';
import RelayAPIService from '../../../services/RelayAPIService';
import { apiFetch } from '../../network/apiFetch';
import { MemoryCloudFiles } from '../cloudFiles';
import { MemoryMeterFiles } from '../meterFiles';
import { PhoneMeter, type KeyValue } from '../phoneMeter';
import { PeCloudBackup, deriveArchiveKey, type BackupKeyProvider } from '../peCloudBackup';
import { Platform } from 'react-native';
import { preparePeCloudAccess, meterTransportForAction, restoreMyPes, backUpMyPes, onWalletUnlocked, lastUnlockMaintenanceReport, runUnlockStep, kickMailboxReceiver } from '../phoneMeterRuntime';
import { acceptedLegalVersions } from '../../legal/legalAcceptance';
import { FakeRelay, openStore, recordPes, envelope, T0 } from './meterTestkit';

const phrase = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const localSalt = 'ab'.repeat(16), foreignSalt = 'cd'.repeat(16);
const service = RelayAPIService as unknown as { getUserId(): Promise<string | null>; getDeviceId(): Promise<string> };
const keyProvider: BackupKeyProvider = {
    async current(options) { const k = await PECloudSync.getArchiveKeyForBackup(options); return k ? { saltHex: k.saltHex, key: hexToBytes(k.keyHex) } : null; },
    async forSalt(salt, options) { const key = await PECloudSync.getArchiveKeyForSalt(salt, options); return key ? hexToBytes(key) : null; },
    async adopt(k) { await PECloudSync.adoptArchiveKey(k.saltHex, Buffer.from(k.key).toString('hex')); },
};
function kv(): KeyValue { const m = new Map<string,string>(); return { getItem: async k => m.get(k) ?? null, setItem: async (k,v) => {m.set(k,v);}, removeItem: async k => {m.delete(k);} }; }
function newMeter(cloud: MemoryCloudFiles, restored: unknown[] = []) {
    return new PhoneMeter({
        files: new MemoryMeterFiles(), cloud, transport: new FakeRelay(), actionTransport: meterTransportForAction,
        backupKeys: keyProvider, kv: kv(),
        activity: { hot: async () => [], archived: async options => { await keyProvider.current(options); return []; }, restore: async (envs, action) => { assertBiometricAction(action); restored.push(...envs); return envs.length; } },
        deviceId: async () => 'new-phone', detailHash: async () => 'd'.repeat(64),
        messageSecretKey: async () => null, openBox: () => null, randomBytes,
        isForeground: () => true, now: () => T0 + 50_000_000,
    });
}
beforeEach(async () => {
    lifecycle.state = 'active';
    Object.assign(wallet, { isAuthenticated: false, termsAcceptedVersion: '', privacyAcceptedVersion: '' });
    receipt.install.mockClear();
    vi.restoreAllMocks(); memory.clear(); vi.mocked(apiFetch).mockReset(); vi.mocked(SeedManager.getMnemonic).mockClear();
    (PECloudSync as unknown as { encryptionKey: string | null }).encryptionKey = null;
    await AsyncStorage.setItem('provian_pe_encryption_salt', localSalt);
    vi.spyOn(LocalAuthentication, 'hasHardwareAsync').mockResolvedValue(true);
    vi.spyOn(LocalAuthentication, 'isEnrolledAsync').mockResolvedValue(true);
    vi.spyOn(LocalAuthentication, 'authenticateAsync').mockResolvedValue({ success: true });
    vi.spyOn(service, 'getUserId').mockResolvedValue('fixture_user'); vi.spyOn(service, 'getDeviceId').mockResolvedValue('fixture_device');
});
async function foreignBackup() {
    const cloud = new MemoryCloudFiles(), { store } = await openStore();
    await recordPes(store, 2); await store.addLegacy([envelope({ envelope_id: 'legacy-foreign-phone' })]);
    const keys: BackupKeyProvider = { current: async () => ({ saltHex: foreignSalt, key: await deriveArchiveKey(phrase, foreignSalt) }), forSalt: async s => deriveArchiveKey(phrase,s), adopt: async () => {} };
    expect((await new PeCloudBackup({ store, cloud, keys, randomBytes }).backup()).ok).toBe(true);
    return cloud;
}
describe('meter operations retain one explicit approval', () => {
    it('enrolls after legal acceptance in the same foreground, using the current approval when offered', async () => {
        const grant = { credential: 'mb1.test', scope: 'a'.repeat(64), renew_at_ms: 42 };
        const request = vi.spyOn(RelayAPIService, 'meterRequest').mockResolvedValue({ status: 200, body: grant, error: null });
        await kickMailboxReceiver();
        expect(request).not.toHaveBeenCalled();
        wallet.isAuthenticated = true;
        await kickMailboxReceiver();
        expect(request).not.toHaveBeenCalled();
        Object.assign(wallet, acceptedLegalVersions());
        await withBiometricAction('Unlock', async action => {
            await kickMailboxReceiver(action);
            await vi.waitFor(() => expect(receipt.install).toHaveBeenCalledWith(grant.credential, grant.scope, 'https://relay.test', 42));
            expect(request).toHaveBeenCalledWith('POST', '/v1/meter/mobile/mailbox/receipt/credential',
                JSON.stringify({ cloud_backup: true }), undefined, action);
        });
    });
    it('restores a foreign-salt backup inside the already running action without queueing a second authentication', async () => {
        const cloud = await foreignBackup(), restored: unknown[] = [], meter = newMeter(cloud, restored);
        let approved!: BiometricAction;
        const result = await withBiometricAction('Restore', async action => {
            approved = action; await keyProvider.current({ allowPrompt: false, biometricAction: action });
            return meter.restoreAfterRecovery(action);
        });
        expect(result.found).toBe(true); expect(result.devices.reduce((n,d) => n+d.imported,0)).toBe(2);
        expect(result.legacy).toBe(1); expect(restored).toHaveLength(3);
        expect(LocalAuthentication.authenticateAsync).toHaveBeenCalledTimes(1);
        expect(SeedManager.getMnemonic).toHaveBeenCalledTimes(2);
        expect(vi.mocked(SeedManager.getMnemonic).mock.calls.every(([action]) => action === approved)).toBe(true);
        expect(await AsyncStorage.getItem('provian_pe_encryption_salt')).toBe(foreignSalt);
    }, 3000);
    it('a user backup joins a foreign salt with that same approval', async () => {
        const cloud = await foreignBackup(), meter = newMeter(cloud);
        const report = await withBiometricAction('Backup', action => meter.backupNow({ allowPrompt: true, biometricAction: action }));
        expect(report.ok).toBe(true); expect(LocalAuthentication.authenticateAsync).toHaveBeenCalledTimes(1);
        expect(await AsyncStorage.getItem('provian_pe_encryption_salt')).toBe(foreignSalt);
    }, 3000);
    it('only explicit browser backup and restore buttons can request Drive sign-in', async () => {
        const platform = Platform.OS;
        Object.assign(Platform, { OS: 'web' });
        try {
            const cloud = await foreignBackup();
            const prepare = vi.fn(async () => { cloud.online = true; return true; });
            Object.assign(cloud, { prepare });
            const meter = newMeter(cloud);
            cloud.online = false;
            expect(await preparePeCloudAccess(meter)).toBe(false);
            expect(prepare).not.toHaveBeenCalled();
            expect((await backUpMyPes(meter)).ok).toBe(true);
            expect(prepare).toHaveBeenCalledWith('button');
            cloud.online = false;
            expect((await restoreMyPes(newMeter(cloud))).found).toBe(true);
            expect(prepare).toHaveBeenCalledTimes(2);
        } finally {
            Object.assign(Platform, { OS: platform });
        }
    });
    it('Google sign-in backgrounds before approval, then the explicit restore prompts once and reads the foreign key', async () => {
        const cloud = await foreignBackup();
        const prepare = vi.fn(async () => {
            lifecycle.state = 'background'; lifecycle.listeners.forEach(fn => fn('background'));
            setTimeout(() => { lifecycle.state = 'active'; lifecycle.listeners.forEach(fn => fn('active')); }, 0);
            return true;
        });
        (cloud as MemoryCloudFiles & { prepare: () => Promise<boolean> }).prepare = prepare;
        const report = await restoreMyPes(newMeter(cloud));
        expect(report.found).toBe(true); expect(report.devices.reduce((n,d) => n+d.imported,0)).toBe(2);
        expect(prepare).toHaveBeenCalledTimes(1); expect(LocalAuthentication.authenticateAsync).toHaveBeenCalledTimes(1);
    }, 3000);
    it('cancelled/offline cloud setup does not authenticate or read a seed for Backup/Restore buttons', async () => {
        const cloud = new MemoryCloudFiles(); cloud.online = false;
        (cloud as MemoryCloudFiles & { prepare: () => Promise<boolean> }).prepare = async () => { throw new Error('user cancelled Google'); };
        const meter = newMeter(cloud);
        expect((await backUpMyPes(meter)).state).toBe('cloud_unavailable');
        await expect(restoreMyPes(meter)).rejects.toThrow('cloud_unavailable');
        expect(LocalAuthentication.authenticateAsync).not.toHaveBeenCalled(); expect(SeedManager.getMnemonic).not.toHaveBeenCalled();
    });
    it('RED: signing in to Google after approval revokes that grant before foreign-salt restore', async () => {
        const cloud = await foreignBackup();
        (cloud as MemoryCloudFiles & { prepare: () => Promise<boolean> }).prepare = async () => {
            lifecycle.state = 'background'; lifecycle.listeners.forEach(fn => fn('background'));
            lifecycle.state = 'active'; lifecycle.listeners.forEach(fn => fn('active')); return true;
        };
        const meter = newMeter(cloud);
        await expect(withBiometricAction('Unsafe old order', async action => {
            await meter.backup.prepareCloud(); return meter.restoreAfterRecovery(action);
        })).rejects.toThrow('backup_key_unavailable');
        expect(SeedManager.getMnemonic).not.toHaveBeenCalled();
    });
    it('unlock primes the foreign salt inside its approval, so scheduled backup later uses only the cache', async () => {
        const cloud = await foreignBackup(), meter = newMeter(cloud);
        await withBiometricAction('Unlock', action => meter.backup.primeKey(action));
        const reads = vi.mocked(SeedManager.getMnemonic).mock.calls.length;
        const result = await meter.backupNow({ allowPrompt: false });
        expect(result.ok).toBe(true); expect(LocalAuthentication.authenticateAsync).toHaveBeenCalledTimes(1);
        expect(SeedManager.getMnemonic).toHaveBeenCalledTimes(reads);
        expect(await AsyncStorage.getItem('provian_pe_encryption_salt')).toBe(foreignSalt);
    });
    it('a stalled archive read releases the unlock approval and still lets the mailbox run', async () => {
        let stopped: AbortSignal | undefined;
        const read = vi.spyOn(PeCloudBackup.prototype, 'primeKey').mockImplementation((_action, signal) => {
            stopped = signal;
            return new Promise(() => undefined);
        });
        const mailbox = vi.spyOn(PhoneMeter.prototype, 'afterUnlock').mockResolvedValue();
        vi.spyOn(RelayAPIService, 'isRegistered').mockResolvedValue(false);
        let approval: BiometricAction | undefined;
        await withBiometricAction('Unlock', async action => {
            approval = action;
            await onWalletUnlocked(null, action, 250);
        });
        expect(read).toHaveBeenCalledOnce();
        expect(stopped?.aborted).toBe(true);
        expect(() => assertBiometricAction(approval)).toThrow();
        expect(mailbox).toHaveBeenCalledOnce();
    });
    it('names the step still running when the unlock window closes, then gives it up at the cap', async () => {
        vi.spyOn(PeCloudBackup.prototype, 'primeKey').mockImplementation(() => new Promise(() => undefined));
        vi.spyOn(PhoneMeter.prototype, 'afterUnlock').mockResolvedValue();
        vi.spyOn(RelayAPIService, 'isRegistered').mockResolvedValue(false);
        const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await withBiometricAction('Unlock', action => onWalletUnlocked(null, action, 100, 400));
        expect(warn.mock.calls.map(c => String(c[0])).join('\n')).toMatch(/unlock maintenance deferred after 100ms; still running: .*cloud-backup-key/);
        await new Promise(r => setTimeout(r, 450));
        const prime = lastUnlockMaintenanceReport().find(r => r.step === 'cloud-backup-key');
        expect(prime?.outcome).toBe('gave_up');
        expect(warn.mock.calls.map(c => String(c[0])).join('\n')).toMatch(/unlock step cloud-backup-key: gave_up/);
    });
    it.each([[true, 'done'], [false, 'failed']] as const)('every unlock registers the wallet inside the unlock approval (relay answers %s)', async (ok, outcome) => {
        vi.spyOn(PeCloudBackup.prototype, 'primeKey').mockResolvedValue(undefined as never);
        vi.spyOn(PhoneMeter.prototype, 'afterUnlock').mockResolvedValue();
        vi.spyOn(RelayAPIService, 'isRegistered').mockResolvedValue(true);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const address = '0x' + '22'.repeat(20);
        let approved!: BiometricAction;
        const register = vi.spyOn(RelayAPIService, 'ensureHumanWalletRegistered').mockImplementation(async (_a, _o, action) => {
            assertBiometricAction(action); return ok;
        });
        await withBiometricAction('Unlock', action => { approved = action; return onWalletUnlocked(address, action, 2_000, 4_000); });
        expect(register).toHaveBeenCalledWith(address, undefined, approved);
        expect(lastUnlockMaintenanceReport().find(r => r.step === 'wallet-registration')?.outcome).toBe(outcome);
    });
    it('registers before the slow key steps, so a slow unlock still signs inside its approval', async () => {
        // The production failure: registration queued behind the key steps reached the relay after
        // the unlock window closed, so the approval could no longer sign the address proof.
        vi.spyOn(PECloudSync, 'getArchiveKeyForBackup').mockImplementation(() => new Promise(() => undefined));
        vi.spyOn(PeCloudBackup.prototype, 'primeKey').mockResolvedValue(undefined as never);
        vi.spyOn(PhoneMeter.prototype, 'afterUnlock').mockResolvedValue();
        vi.spyOn(RelayAPIService, 'isRegistered').mockResolvedValue(true);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const address = '0x' + '33'.repeat(20);
        const register = vi.spyOn(RelayAPIService, 'ensureHumanWalletRegistered').mockImplementation(async (_a, _o, action) => {
            assertBiometricAction(action); return true;
        });
        await withBiometricAction('Unlock', action => onWalletUnlocked(address, action, 200, 400));
        expect(register).toHaveBeenCalledOnce();
        expect(lastUnlockMaintenanceReport().find(r => r.step === 'wallet-registration')?.outcome).toBe('done');
    });
    it('every unlock step settles: done, failed or gave up', async () => {
        const report: Parameters<typeof runUnlockStep>[3] = [];
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await Promise.all([
            runUnlockStep('ok', async () => 1, 50, report),
            runUnlockStep('bad', async () => { throw new Error('boom'); }, 50, report),
            runUnlockStep('stuck', () => new Promise(() => undefined), 50, report),
        ]);
        expect(Object.fromEntries(report.map(r => [r.step, r.outcome]))).toEqual({ ok: 'done', bad: 'failed', stuck: 'gave_up' });
    });
    it.each(['cold', 'rotated'])('export uses its explicit transport for %s credentials and preserves all local records', async mode => {
        let secret: string | null = mode === 'cold' ? null : 'old-secret';
        vi.spyOn(RelayAPIService, 'getAuthSecret').mockImplementation(async () => secret);
        let approved!: BiometricAction;
        const recover = vi.spyOn(RelayAPIService, 'recoverRelayCredentials').mockImplementation(async (_wallet, action) => {
            assertBiometricAction(action); expect(action).toBe(approved); secret = 'new-secret'; return { userId: 'fixture_user', authSecret: secret, recovered: true };
        });
        let count = 0;
        vi.mocked(apiFetch).mockImplementation(async () => { count++; return new Response(JSON.stringify({ items: [], next: null }), { status: mode === 'rotated' && count === 1 ? 401 : 200 }); });
        const meter = newMeter(new MemoryCloudFiles()); await meter.start();
        await meter.store.addLegacy([envelope({ envelope_id: 'preserved-private-record' })]);
        const result = await withBiometricAction('Export', action => { approved = action; return meter.exportAllPes({ owner: { walletId: 'fixture_user', address: null }, appVersion: 'test', biometricAction: action }); });
        expect(result.text).toContain('preserved-private-record');
        expect(result.text).not.toContain('mailbox_not_checked');
        expect(recover).toHaveBeenCalledTimes(1); expect(LocalAuthentication.authenticateAsync).toHaveBeenCalledTimes(1);
    });
    it('RED: scheduling permission alone cannot authenticate a missing current or foreign-salt key', async () => {
        expect(await PECloudSync.getArchiveKeyForBackup({ allowPrompt: true })).toBe(null);
        expect(await PECloudSync.getArchiveKeyForSalt(foreignSalt, { allowPrompt: true })).toBe(null);
        expect(LocalAuthentication.authenticateAsync).not.toHaveBeenCalled(); expect(SeedManager.getMnemonic).not.toHaveBeenCalled();
    });
    it('RED: a completed action cannot unlock an uncached foreign salt later', async () => {
        let ended!: BiometricAction;
        await withBiometricAction('Earlier', async action => { ended = action; });
        expect(await PECloudSync.getArchiveKeyForSalt(foreignSalt, { allowPrompt: true, biometricAction: ended })).toBe(null);
        expect(SeedManager.getMnemonic).not.toHaveBeenCalled(); expect(LocalAuthentication.authenticateAsync).toHaveBeenCalledTimes(1);
    });
});

it('a revoked backup cannot occupy the next wallet unlock while iCloud is still verifying', async () => {
    const meter = newMeter(new MemoryCloudFiles());
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    let old: BiometricAction | undefined;
    vi.spyOn(meter, 'backupNow').mockImplementation(async options => {
        old = options.biometricAction;
        assertBiometricAction(old);
        await gate;
        return { state: 'ok', ok: true, uploaded: 1, skippedUnchanged: 0, error: null };
    });
    const result = backUpMyPes(meter);
    try {
        await vi.waitFor(() => expect(old).toBeDefined());
        lifecycle.state = 'background'; lifecycle.listeners.forEach(fn => fn('background'));
        lifecycle.state = 'active'; lifecycle.listeners.forEach(fn => fn('active'));
        expect(() => assertBiometricAction(old)).toThrow();
        let opened = false;
        const unlock = withBiometricAction('Unlock', async action => {
            assertBiometricAction(action);
            expect(action).not.toBe(old);
            opened = true;
        });
        await vi.waitFor(() => expect(opened).toBe(true), { timeout: 750 });
        await unlock;
        expect(LocalAuthentication.authenticateAsync).toHaveBeenCalledTimes(2);
    } finally {
        finish();
        expect((await result).ok).toBe(true);
    }
});
