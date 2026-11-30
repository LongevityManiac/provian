/**
 * Strengthening an older Google Drive backup (rewrapCloudBackup), and which envelope each
 * platform writes, with the REAL envelope crypto against an emulation of each native backend:
 * Google Drive app-data files on Android and the web app; iCloud Keychain items on iPhone.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptBackupEnvelope, type StoredBackup } from './cloudBackupEnvelope';
/** A module-reset-safe match for DriveBackupPasswordError. */
const PASSWORD_RULE = { code: 'DRIVE_BACKUP_PASSWORD_RULE' };

const WALLET_A = '0xAaAaaAAAaAaaAaAaAAAAAAAAAaAAAaaaAAaaaaAa';
const MNEMONIC_A = 'alpha alpha alpha alpha alpha alpha alpha alpha alpha alpha alpha about';
const DEVICE = { address: WALLET_A, mnemonic: MNEMONIC_A };
const platform = { OS: 'android' as 'ios' | 'android' | 'web' };
const storage = new Map<string, string>();

type Op = { op: 'store' | 'retrieve' | 'delete'; key: string };

class FakeCloud {
    readonly items = new Map<string, string>();
    readonly log: Op[] = [];
    signedIn = true;
    /** Corrupt the next upload under a key matching this (one bad upload), then behave. */
    corruptNext: RegExp | null = null;
    /** Fail (throw) the next upload under a key matching this, without storing it. */
    failNext: RegExp | null = null;
    constructor(readonly os: 'ios' | 'android' | 'web') {}
    private fileOf(key: string) { return this.os === 'ios' ? key : `provian_backup_${key}.enc`; }
    module() {
        const drive = this.os !== 'ios';
        return {
            store: async (key: string, value: string) => {
                this.log.push({ op: 'store', key });
                if (this.failNext?.test(key)) { this.failNext = null; throw new Error('Drive store failed: 503'); }
                const corrupt = this.corruptNext?.test(key) ?? false;
                if (corrupt) this.corruptNext = null;
                this.items.set(this.fileOf(key), corrupt ? value.slice(0, -4) + 'beef' : value);
                return true;
            },
            retrieve: async (key: string) => {
                this.log.push({ op: 'retrieve', key });
                if (drive && !this.signedIn) return null;
                return this.items.get(this.fileOf(key)) ?? null;
            },
            deleteSyncedItem: async (key: string) => { this.log.push({ op: 'delete', key }); this.items.delete(this.fileOf(key)); return true; },
            verifySync: async (key: string) => this.items.has(this.fileOf(key)),
            isSyncVerified: async () => this.signedIn,
            listKeys: async () => [...this.items.keys()],
            ...(drive ? { signIn: async () => { this.signedIn = true; return true; } } : {}),
        };
    }
}

let cloud = new FakeCloud('android');

// Real 600K PBKDF2 and 64 MiB scrypt derivations: slow on a loaded machine, not stuck.
vi.setConfig({ testTimeout: 60_000 });

vi.mock('react-native', () => ({
    get Platform() { return platform; },
    get NativeModules() { return { ProvianCloudKeychainSync: cloud.module() }; },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
    getItem: async (k: string) => storage.get(k) ?? null,
    setItem: async (k: string, v: string) => { storage.set(k, v); },
    removeItem: async (k: string) => { storage.delete(k); },
} }));
vi.mock('../../wallet/SeedManager', () => ({ default: {
    getMnemonic: async () => DEVICE.mnemonic,
    getEVMAddress: async () => DEVICE.address,
    getBackupIdentityAddress: async () => DEVICE.address,
} }));
vi.mock('../../recourse/human-account', () => ({
    deriveHumanAccount: async () => ({ evm: DEVICE.address.toLowerCase(), sol: 'fixture' }),
    readHumanAccountSelection: async () => null,
}));
vi.mock('../../security/KeyManager', () => ({ default: { getKeyAttestation: async () => ({ tier: 'software' }) } }));
vi.mock('../../security/securityLogger', () => ({ default: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../security/hmacAsyncStorage', () => ({ setItemHmac: async () => undefined }));
vi.mock('../../security/biometricAction', () => ({
    withBiometricAction: async (_label: string, fn: (a: unknown) => Promise<unknown>) => fn({ id: 'test' }),
    assertBiometricAction: () => undefined,
}));

async function load() {
    vi.resetModules();
    return import('./CloudBackupV2');
}

const PRIMARY = 'provian_cloud_backup_v2';
const OWN = `provian_cloud_backup_v2__${WALLET_A.toLowerCase()}`;
const STAGING = `provian_cloud_backup_staging__${WALLET_A.toLowerCase()}`;
const file = (key: string) => (cloud.os === 'ios' ? key : `provian_backup_${key}.enc`);

/** A version-2 Drive backup as older builds wrote it: 600K PBKDF2, 6-digit PIN. */
const legacyBlobs = new Map<string, Promise<string>>();
async function legacyBlob(options: { named: boolean; mnemonic?: string }): Promise<string> {
    // Each 600K derivation is slow; make each distinct blob once per run.
    const cacheKey = `${options.named}:${options.mnemonic ?? ''}`;
    let blob = legacyBlobs.get(cacheKey);
    if (!blob) {
        blob = encryptBackupEnvelope({
            mnemonic: options.mnemonic ?? MNEMONIC_A,
            wallet_address: WALLET_A,
            chain_ids: [8453],
            created_at: '2026-06-01T00:00:00.000Z',
            device_info: { platform: 'android', attestation_tier: 'software' },
        }, '123456').then(envelope => JSON.stringify(options.named ? { ...envelope, wallet_address: WALLET_A.toLowerCase() } : envelope));
        legacyBlobs.set(cacheKey, blob);
    }
    return blob;
}

const NEW_PASSWORD = 'a much better password';

describe.each(['android', 'web'] as const)('re-wrap of an older Google Drive backup (%s)', (os) => {
    beforeEach(() => {
        platform.OS = os;
        cloud = new FakeCloud(os);
        storage.clear();
    });

    it('is due for a version-2 blob, replaces it only after the new one is staged and proven, and the new blob restores', async () => {
        // The old blob holds a DIFFERENT phrase than the device: the new backup must take the
        // seed from this device's secure storage, never from the old blob.
        cloud.items.set(file(PRIMARY), await legacyBlob({ named: true, mnemonic: 'old old old old old old old old old old old old' }));
        const B = await load();
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(true);

        expect(await B.rewrapCloudBackup(NEW_PASSWORD)).toBe('rewrapped');

        const stored = JSON.parse(cloud.items.get(file(PRIMARY))!) as StoredBackup;
        expect(stored.version).toBe(3);
        expect(stored.version === 3 && stored.kdf).toEqual({ name: 'scrypt', N: 65536, r: 8, p: 1, dkLen: 32 });
        expect(stored.wallet_address).toBe(WALLET_A.toLowerCase());
        expect((await B.retrieveCloudBackup(NEW_PASSWORD))?.mnemonic).toBe(MNEMONIC_A);
        await expect(B.retrieveCloudBackup('123456')).rejects.toThrow();
        expect(cloud.items.has(file(STAGING))).toBe(false);
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(false);

        // Order: staged, read back from the cloud, and only then written over the old blob.
        const stagedAt = cloud.log.findIndex(e => e.op === 'store' && e.key === STAGING);
        const stagedReadAt = cloud.log.findIndex((e, i) => i > stagedAt && e.op === 'retrieve' && e.key === STAGING);
        const replacedAt = cloud.log.findIndex(e => e.op === 'store' && e.key === PRIMARY);
        expect(stagedAt).toBeGreaterThanOrEqual(0);
        expect(stagedReadAt).toBeGreaterThan(stagedAt);
        expect(replacedAt).toBeGreaterThan(stagedReadAt);
    });

    it('RED: a staged copy that does not read back intact never replaces the old blob', async () => {
        const old = await legacyBlob({ named: true });
        cloud.items.set(file(PRIMARY), old);
        cloud.corruptNext = /staging/;
        const B = await load();
        await expect(B.rewrapCloudBackup(NEW_PASSWORD)).rejects.toThrow(/previous backup is unchanged/);
        expect(cloud.items.get(file(PRIMARY))).toBe(old);
        expect(cloud.log.some(e => e.op === 'store' && e.key === PRIMARY)).toBe(false);
        expect(cloud.items.has(file(STAGING))).toBe(false);
        expect((await B.retrieveCloudBackup('123456'))?.mnemonic).toBe(MNEMONIC_A);
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(true);
    });

    it('RED: a failed final write puts the old blob back, so a restorable backup always remains', async () => {
        const old = await legacyBlob({ named: true });
        cloud.items.set(file(PRIMARY), old);
        cloud.corruptNext = /^provian_cloud_backup_v2$/;
        const B = await load();
        await expect(B.rewrapCloudBackup(NEW_PASSWORD)).rejects.toThrow(/previous backup is unchanged/);
        expect(cloud.items.get(file(PRIMARY))).toBe(old);
        expect((await B.retrieveCloudBackup('123456'))?.mnemonic).toBe(MNEMONIC_A);
        expect(cloud.items.has(file(STAGING))).toBe(false);

        // An upload that errors out is handled the same way, and a later retry succeeds.
        cloud.failNext = /^provian_cloud_backup_v2$/;
        await expect(B.rewrapCloudBackup(NEW_PASSWORD)).rejects.toThrow(/previous backup is unchanged/);
        expect(cloud.items.get(file(PRIMARY))).toBe(old);
        expect(await B.rewrapCloudBackup(NEW_PASSWORD)).toBe('rewrapped');
        expect((await B.retrieveCloudBackup(NEW_PASSWORD))?.mnemonic).toBe(MNEMONIC_A);
    });

    it('RED: a password that fails the Drive rule writes nothing', async () => {
        const old = await legacyBlob({ named: true });
        cloud.items.set(file(PRIMARY), old);
        const B = await load();
        await expect(B.rewrapCloudBackup('1234567890')).rejects.toMatchObject(PASSWORD_RULE);
        await expect(B.rewrapCloudBackup('short1')).rejects.toMatchObject(PASSWORD_RULE);
        expect(cloud.log.filter(e => e.op === 'store')).toEqual([]);
        expect(cloud.items.get(file(PRIMARY))).toBe(old);
    });

    it('a blob that names no wallet is never overwritten: the strong backup goes under this wallet\'s own key', async () => {
        const old = await legacyBlob({ named: false });
        cloud.items.set(file(PRIMARY), old);
        const B = await load();
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(true);
        expect(await B.rewrapCloudBackup(NEW_PASSWORD)).toBe('rewrapped');
        expect(cloud.items.get(file(PRIMARY))).toBe(old);
        expect((JSON.parse(cloud.items.get(file(OWN))!) as StoredBackup).version).toBe(3);
        expect((await B.retrieveCloudBackup(NEW_PASSWORD, OWN))?.mnemonic).toBe(MNEMONIC_A);
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(false);
    });

    it('a strong (version-3) backup is not due; a new Drive backup is version 3 and refuses a 6-digit PIN', async () => {
        const B = await load();
        await expect(B.createCloudBackup('123456')).rejects.toMatchObject(PASSWORD_RULE);
        await B.createCloudBackup(NEW_PASSWORD);
        expect((JSON.parse(cloud.items.get(file(PRIMARY))!) as StoredBackup).version).toBe(3);
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(false);
        expect(await B.rewrapCloudBackup(NEW_PASSWORD)).toBe('not_needed');
    });

    it('signed out of Google at unlock: what this device recorded decides, and asks again until done', async () => {
        cloud.items.set(file(PRIMARY), await legacyBlob({ named: true }));
        storage.set('@provian_cloud_backup_enabled', 'true');
        cloud.signedIn = false;
        const B = await load();
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(true);
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(true); // every unlock until done
        expect(await B.rewrapCloudBackup(NEW_PASSWORD)).toBe('rewrapped'); // signs in first
        cloud.signedIn = false;
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(false);
    });

    it('restoring a strong backup records it, so the next unlock does not ask', async () => {
        const B = await load();
        await B.createCloudBackup(NEW_PASSWORD);
        storage.clear();
        storage.set('@provian_cloud_backup_enabled', 'true');
        expect((await B.retrieveCloudBackup(NEW_PASSWORD))?.mnemonic).toBe(MNEMONIC_A);
        cloud.signedIn = false;
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(false);
    });
});

describe('iPhone: iCloud Keychain backups stay exactly as they are', () => {
    beforeEach(() => {
        platform.OS = 'ios';
        cloud = new FakeCloud('ios');
        storage.clear();
    });

    it('a new iCloud backup is still the version-2 PBKDF2 600K envelope and still takes a 6-digit PIN', async () => {
        const B = await load();
        await B.createCloudBackup('123456');
        const stored = JSON.parse(cloud.items.get(PRIMARY)!) as StoredBackup;
        expect(stored.version).toBe(2);
        expect(stored.version === 2 && stored.iterations).toBe(600_000);
        expect('kdf' in stored).toBe(false);
        expect((await B.retrieveCloudBackup('123456'))?.mnemonic).toBe(MNEMONIC_A);
    });

    it('RED control for the routing: the same 6-digit PIN is refused for a Drive backup', async () => {
        platform.OS = 'android';
        cloud = new FakeCloud('android');
        const B = await load();
        await expect(B.createCloudBackup('123456')).rejects.toMatchObject(PASSWORD_RULE);
    });

    it('an old iCloud backup is never re-wrapped and never touched', async () => {
        const old = await legacyBlob({ named: true });
        cloud.items.set(PRIMARY, old);
        storage.set('@provian_cloud_backup_enabled', 'true');
        const B = await load();
        expect(await B.driveBackupRewrapDue(WALLET_A)).toBe(false);
        expect(await B.rewrapCloudBackup(NEW_PASSWORD)).toBe('not_needed');
        expect(cloud.items.get(PRIMARY)).toBe(old);
        expect(cloud.log).toEqual([]);
    });
});
