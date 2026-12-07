import { withBiometricAction, assertBiometricAction, type BiometricAction } from '../../security/biometricAction';
/**
 * CloudBackupV2 - PIN-encrypted cloud backup of the BIP-39 mnemonic
 *
 * WHAT IS BACKED UP:
 * - The 12-word BIP-39 mnemonic (the only thing required to restore the wallet)
 * - Wallet address, chain IDs, device info (for display during recovery)
 *
 * ENCRYPTION:
 * - iCloud Keychain (iPhone): user-chosen backup password (6–64 characters) → PBKDF2 (600K
 *   iterations, SHA-256; legacy blobs record 100K and still decrypt) → 32-byte key. Unchanged.
 * - Google Drive (Android app, web app): a password of 10–64 characters that is not only digits
 *   → scrypt (N=2^16, r=8, p=1: 64 MiB per guess, recorded in the envelope) → 32-byte key.
 *   An older Drive backup (PBKDF2) still restores, and is re-wrapped at the next unlock
 *   (rewrapCloudBackup) under a password that meets the Drive rule.
 * - AES-256-GCM encrypts the JSON payload (mnemonic included)
 * - Salt (32 bytes) + nonce (12 bytes) stored alongside ciphertext
 * - The cloud provider only ever sees opaque ciphertext
 *
 * STORAGE:
 * - iOS: native ProvianCloudKeychainSync module, which issues SecItemAdd with
 *   kSecAttrSynchronizable = kCFBooleanTrue in the "ai.provian.cloudkeychain"
 *   access group. This is what actually makes the item sync via iCloud Keychain.
 *   expo-secure-store does NOT expose the synchronizable flag, so an earlier
 *   revision that used SecureStore was writing device-local items despite the
 *   comment claiming otherwise. That bug is fixed here.
 * - Android: same native module, backed by Google Drive's appDataFolder
 *   (DriveScopes.DRIVE_APPDATA, app-private encrypted scope). Block Store was
 *   the previous backend; Drive replaces it because Block Store only restores
 *   during the OS setup wizard, while Drive is retrievable any time the user
 *   is signed into the right Google account.
 *
 * RECOVERY FLOW:
 * 1. Retrieve encrypted blob from cloud keychain (same native module, any device
 *    signed into the same Apple/Google account).
 * 2. User enters PIN → PBKDF2 derive key → AES-GCM decrypt (auth tag failure
 *    surfaces as a wrong-PIN error in the caller).
 * 3. SeedManager.importMnemonic(decrypted.mnemonic) restores the wallet.
 */

import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import SeedManager from '../../wallet/SeedManager';
import KeyManager from '../../security/KeyManager';
import securityLog from '../../security/securityLogger';
import { getItemHmac, setItemHmac } from '../../security/hmacAsyncStorage';
import {
    storeSynced,
    retrieveSynced,
    deleteSynced,
    verifySync,
    isCloudKeychainAvailable,
    isSyncAvailable,
    listSyncedKeys,
    signInForRecovery,
} from './ProvianCloudKeychainSync';
import {
    PRIMARY_BACKUP_KEY,
    WALLET_BACKUP_KEY_PREFIX,
    walletBackupKey,
    backupOwnerOf,
    resolveBackupTarget,
    listBackupEntries,
    walletHasBackup,
    walletBackupStatus,
    type WalletBackupStatus,
    backupKeysToDelete,
    type CloudBackupEntry,
    rewrapPlan,
    rewrapStagingKey,
} from './cloudBackupSlots';
import {
    encryptBackupEnvelope,
    encryptDriveBackupEnvelope,
    decryptBackupEnvelope,
    isKnownBackupVersion,
    validatePin,
    type CloudBackupPayload,
    type StoredBackup,
} from './cloudBackupEnvelope';
import { assertDriveBackupPassword } from './backupPassword';
import { driveScrypt } from './driveScrypt';
import { translate } from '../../../i18n/translate';
import { deriveHumanAccount, readHumanAccountSelection } from '../../recourse/human-account';

// The envelope crypto (types, KDF, encrypt/decrypt, iteration constants)
// lives in cloudBackupEnvelope.ts — a dependency-light module so the
// round trip is testable without the native module graph. This file owns
// device I/O: biometric session, keychain sync, verification, rollback.
export type { CloudBackupPayload, StoredBackup } from './cloudBackupEnvelope';
export type { CloudBackupEntry, WalletBackupStatus } from './cloudBackupSlots';

// =============================================================================
// CONSTANTS
// =============================================================================

// The primary key; a wallet past the first on one cloud account has its own key (cloudBackupSlots.ts).
const STORE_KEY = PRIMARY_BACKUP_KEY;
const LAST_BACKUP_AT_KEY = '@provian_last_cloud_backup_at';

/**
 * Record that a backup of this wallet was just made (shown as "Last backup"). Every backup the
 * person makes calls it: Drive here, and the web app's passkey backup, which Provian stores sealed.
 * The time is recorded with the wallet it belongs to, so another wallet on this device never shows it.
 */
export async function recordBackupMadeNow(walletAddress: string): Promise<void> {
    await setItemHmac<LastBackupRecord>(LAST_BACKUP_AT_KEY, { wallet: walletAddress.toLowerCase(), at: new Date().toISOString() });
}

interface LastBackupRecord { wallet: string; at: string }

/**
 * When this wallet's last backup was made: `at` is null when none is recorded for it. A time written
 * before backups were recorded per wallet names no wallet; it comes back as `legacy`, and the caller
 * shows it only when it has its own proof that this wallet is backed up.
 */
export async function lastBackupFor(walletAddress: string): Promise<{ at: string | null; legacy: boolean }> {
    const value = await getItemHmac<LastBackupRecord | string>(LAST_BACKUP_AT_KEY).catch(() => null);
    if (typeof value === 'string') return { at: value, legacy: true };
    if (!value || typeof value !== 'object' || typeof value.wallet !== 'string' || typeof value.at !== 'string') {
        return { at: null, legacy: false };
    }
    const wanted = new Set([walletAddress.toLowerCase()]);
    const identity = await backupIdentity(walletAddress).catch(() => walletAddress);
    wanted.add(identity.toLowerCase());
    return { at: wanted.has(value.wallet) ? value.at : null, legacy: false };
}

// Base, Arbitrum, Optimism - the three supported EVM chains. This array is
// EVM chain IDs only (used for display); the same single BIP-39 seed also
// derives the wallet's Solana address (ed25519, m/44'/501'/0'/0'), so one
// encrypted backup restores every chain including Solana.
const DEFAULT_CHAIN_IDS = [8453, 42161, 10];

/**
 * Which wallet's Drive backup on this device is known to be a version-3 (scrypt) envelope: the
 * lowercase root address, written after a strengthened backup is written and verified or after one
 * is restored. Read at unlock only when Drive cannot be read without a sign-in (the web app holds
 * its Google token in memory only); a readable Drive is always the authority.
 */
export const DRIVE_BACKUP_STRONG_MARK = '@provian_drive_backup_scrypt_v1';
const CLOUD_BACKUP_ENABLED_KEY = '@provian_cloud_backup_enabled';

/** Whether this platform's cloud backup lives in Google Drive (the Android app and the web app). */
export function backupLivesInDrive(): boolean {
    return Platform.OS !== 'ios';
}

/** Encrypt `payload` for this platform: iCloud Keychain keeps its version-2 envelope; Drive gets version 3. */
async function encryptForThisPlatform(payload: CloudBackupPayload, password: string): Promise<StoredBackup> {
    if (!backupLivesInDrive()) return encryptBackupEnvelope(payload, password);
    return encryptDriveBackupEnvelope(payload, password, { scrypt: await driveScrypt() });
}

/** The payload backed up for the wallet whose seed is on this device. */
async function buildBackupPayload(biometricAction: BiometricAction): Promise<{ payload: CloudBackupPayload; rootEvm: string; mnemonic: string }> {
    const mnemonic = await SeedManager.getMnemonic(biometricAction);
    if (!mnemonic) {
        throw new Error('No mnemonic found: wallet not created');
    }

    // The wallet address is derived from the same seed, but we cache it in
    // the payload for fast display during recovery before the seed is rehydrated.
    // getEVMAddress() returns public material only and wipes the derived
    // private key internally.
    const address = await SeedManager.getEVMAddress(biometricAction);
    const rootAccount = await deriveHumanAccount(mnemonic, 0);
    const recourseAccount = await readHumanAccountSelection(rootAccount.evm);
    if (recourseAccount && recourseAccount.evm !== address.toLowerCase()) throw new Error('recourse_backup_account_mismatch');

    const attestation = await KeyManager.getKeyAttestation();
    const payload: CloudBackupPayload = {
        mnemonic,
        wallet_address: address,
        ...(recourseAccount ? { recourse_account: recourseAccount } : {}),
        chain_ids: DEFAULT_CHAIN_IDS,
        created_at: new Date().toISOString(),
        device_info: {
            platform: Platform.OS === 'ios' ? 'ios' : 'android',
            attestation_tier: attestation.tier,
        },
    };
    return { payload, rootEvm: rootAccount.evm, mnemonic };
}

async function markDriveBackupStrong(rootEvm: string | null): Promise<void> {
    if (!backupLivesInDrive()) return;
    if (rootEvm) await AsyncStorage.setItem(DRIVE_BACKUP_STRONG_MARK, rootEvm.toLowerCase()).catch(() => undefined);
    else await AsyncStorage.removeItem(DRIVE_BACKUP_STRONG_MARK).catch(() => undefined);
}

// =============================================================================
// PUBLIC API
// =============================================================================

/**
 * Create an encrypted cloud backup of the wallet's BIP-39 mnemonic.
 *
 * Reads the mnemonic from SeedManager, the wallet address from AsyncStorage,
 * encrypts the whole payload with the PIN-derived key, and stores it in
 * the cloud-synced keychain. It never replaces another wallet's backup: when the account's
 * primary holds one, this wallet's backup goes under its own key beside it.
 *
 * @param pin - User-chosen PIN (6+ characters)
 */
export async function createCloudBackup(pin: string, biometricAction?: BiometricAction): Promise<void> {
    // iCloud Keychain keeps its rule; a new Google Drive backup needs 10+ characters, not only digits.
    if (backupLivesInDrive()) assertDriveBackupPassword(pin);
    else validatePin(pin);

    // [Group 1 / M-2] Reading the mnemonic requires a biometric session.
    return await withBiometricAction(translate('biometricPrompts.confirmCloudBackup', 'Confirm cloud backup'), async (biometricAction) => {
        assertBiometricAction(biometricAction);

        const mnemonic = await SeedManager.getMnemonic(biometricAction);
        if (!mnemonic) {
            throw new Error('No mnemonic found: wallet not created');
        }

        // The wallet address is derived from the same seed, but we cache it in
        // the payload for fast display during recovery before the seed is rehydrated.
        // getEVMAddress() returns public material only and wipes the derived
        // private key internally.
        const address = await SeedManager.getEVMAddress(biometricAction);
        const rootAccount = await deriveHumanAccount(mnemonic, 0);
        const recourseAccount = await readHumanAccountSelection(rootAccount.evm);
        if (recourseAccount && recourseAccount.evm !== address.toLowerCase()) throw new Error('recourse_backup_account_mismatch');

        // A second wallet on the same iCloud / Google account never overwrites the first wallet's
        // backup. The primary is written only for its own wallet (a re-backup) or when empty;
        // when it holds another wallet's backup — or one written before the owner was recorded —
        // this wallet's backup goes under its own key and the other stays untouched. A read
        // failure is never taken as "empty": writing the primary over a backup we could not
        // read could destroy it, so a failed read stops the backup.
        // Google Drive (Android, web) answers `null` to a read while no Google account is signed
        // in, and the Android write then signs in — so the check would see "empty" and the write
        // would land on the signed-in account's primary, over another wallet's backup. Sign in
        // first so the check reads the account the write will land on.
        if (backupLivesInDrive() && !(await signInForRecovery())) {
            throw new Error('Sign in to Google Drive to back up this wallet.');
        }
        const targetKey = resolveBackupTarget({
            address: rootAccount.evm,
            primaryRaw: await retrieveSynced(STORE_KEY),
            walletKeyRaw: await retrieveSynced(walletBackupKey(rootAccount.evm)),
        }).key;

        const attestation = await KeyManager.getKeyAttestation();

        const payload: CloudBackupPayload = {
            mnemonic,
            wallet_address: address,
            ...(recourseAccount ? { recourse_account: recourseAccount } : {}),
            chain_ids: DEFAULT_CHAIN_IDS,
            created_at: new Date().toISOString(),
            device_info: {
                platform: Platform.OS === 'ios' ? 'ios' : 'android',
                attestation_tier: attestation.tier,
            },
        };

        // Encrypt (async KDF — yields to the event loop so the UI stays live through the
        // derivation): iCloud Keychain's PBKDF2 envelope on iPhone, the scrypt envelope in Drive.
        const stored: StoredBackup = { ...(await encryptForThisPlatform(payload, pin)), wallet_address: rootAccount.evm.toLowerCase() };

        if (!isCloudKeychainAvailable()) {
            throw new Error(
                'Cloud keychain native module is not linked. Rebuild the native app ' +
                '(Expo Go does not include custom native modules).',
            );
        }

        // Store as JSON via the native sync module (iCloud Keychain / Google Drive).
        await storeSynced(targetKey, JSON.stringify(stored));

        // Post-write verification: confirm the item carries the synchronizable flag
        // (iOS) or is retrievable from the Drive appDataFolder (Android). A write
        // that lands in a local-only keychain is worse than no backup - it gives
        // the user false confidence. If verification fails, we roll back and surface
        // the error.
        const synced = await verifySync(targetKey);
        if (!synced) {
            // Roll back the local-only write. Make a failed cleanup OBSERVABLE - a
            // swallowed delete error leaves an orphaned (unverified) backup blob
            // behind, which we should be able to see in logs. The user-facing error
            // below is unchanged.
            // Only the key this call wrote: a failed write under this wallet's own key never
            // touches the primary (another wallet's backup).
            await deleteSynced(targetKey).catch((err) => {
                securityLog.warn(
                    'CloudBackupV2',
                    `Failed to delete unverified backup during rollback (orphaned blob may remain): ${err instanceof Error ? err.message : String(err)
                    }`,
                );
            });
            throw new Error(
                'Backup did not land in the cloud-synced keychain. Verify iCloud / Google ' +
                'account is signed in and try again.',
            );
        }

        securityLog.log('CloudBackupV2', `Cloud backup created, stored, and sync verified (${targetKey === STORE_KEY ? 'primary' : 'own key'})`);

        // Last-backup timestamp for the Settings status indicator. Written only
        // after the cloud-side write and verifySync both succeed; not stored
        // inside the encrypted blob since reading it would otherwise require the
        // PIN. [Group 8 / chunk-i] HMAC-protected so a filesystem-access attacker
        // cannot spoof a recent timestamp to mislead the user about backup status.
        await recordBackupMadeNow(rootAccount.evm);
        if (stored.version === 3) await markDriveBackupStrong(rootAccount.evm);

    }, biometricAction);
}

/**
 * Retrieve and decrypt the cloud backup.
 *
 * @param pin - The PIN used during backup creation
 * @returns The decrypted backup payload (including the mnemonic), or null if no backup exists
 * @throws If the PIN is wrong (GCM auth tag verification fails)
 */
export async function retrieveCloudBackup(pin: string, key: string = STORE_KEY): Promise<CloudBackupPayload | null> {
    validatePin(pin);
    if (key !== STORE_KEY && !key.startsWith(WALLET_BACKUP_KEY_PREFIX)) {
        throw new Error('Not a cloud backup key');
    }

    const raw = await retrieveSynced(key);
    if (!raw) {
        securityLog.log('CloudBackupV2', 'No cloud backup found');
        return null;
    }

    let stored: StoredBackup;
    try {
        stored = JSON.parse(raw);
    } catch {
        securityLog.error('CloudBackupV2', 'Failed to parse stored backup');
        return null;
    }

    if (!isKnownBackupVersion(stored.version)) {
        securityLog.error('CloudBackupV2', `Unsupported backup version: ${String((stored as { version?: unknown }).version)}`);
        return null;
    }

    // Decrypt by the envelope's own fields: version 2 at its recorded PBKDF2 count (legacy
    // fallback inside), version 3 at its recorded scrypt parameters.
    // Throws if the password is wrong (GCM auth tag mismatch).
    const payload: CloudBackupPayload = stored.version === 3
        ? await decryptBackupEnvelope(stored, pin, { scrypt: await driveScrypt() })
        : await decryptBackupEnvelope(stored, pin);

    // A restored Drive backup that is already strong is not re-wrapped at the next unlock; one
    // that is not, is.
    if (backupLivesInDrive()) {
        const owner = backupOwnerOf(raw);
        if (stored.version === 3 && owner) await markDriveBackupStrong(owner);
        else await markDriveBackupStrong(null);
    }

    securityLog.log('CloudBackupV2', `Cloud backup retrieved for ${payload.wallet_address}`);
    return payload;
}

/**
 * Every backup the cloud account holds, without decrypting : the primary
 * and each wallet's own key. When the native build cannot enumerate keys (an iPhone build older
 * than key listing), only the primary is known — the caller is told so via `complete: false`.
 * A read that fails throws: a backup that could not be read is never reported as absent.
 */
export async function listCloudBackups(): Promise<{ entries: CloudBackupEntry[]; complete: boolean }> {
    const primaryRaw = await retrieveSynced(STORE_KEY);
    let keys: string[] | null = null;
    try {
        keys = await listSyncedKeys();
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message !== 'cloud_keychain_list_unsupported') throw err;
        securityLog.warn('CloudBackupV2', `Backup keys could not be listed: ${message}`);
    }
    const walletKeys: Array<{ key: string; raw: string | null }> = [];
    for (const key of keys ?? []) {
        if (!key.startsWith(WALLET_BACKUP_KEY_PREFIX)) continue;
        walletKeys.push({ key, raw: await retrieveSynced(key) });
    }
    return { entries: listBackupEntries({ primaryRaw, walletKeys }), complete: keys !== null };
}

/**
 * Check if a cloud backup exists (without decrypting). With a wallet address: whether THAT
 * wallet has a completed backup (the primary names it, or its own key holds one).
 */
async function backupIdentity(forWalletAddress: string): Promise<string> {
    const root = await SeedManager.getBackupIdentityAddress();
    if (!root) return forWalletAddress;
    const current = await readHumanAccountSelection(root);
    return forWalletAddress.toLowerCase() === root.toLowerCase() || current?.evm === forWalletAddress.toLowerCase()
        ? root : forWalletAddress;
}
export async function hasCloudBackup(forWalletAddress?: string): Promise<boolean> {
    if (forWalletAddress) {
        forWalletAddress = await backupIdentity(forWalletAddress);
        return walletHasBackup({
            address: forWalletAddress,
            primaryRaw: await retrieveSynced(STORE_KEY),
            walletKeyRaw: await retrieveSynced(walletBackupKey(forWalletAddress)),
        });
    }
    return (await listCloudBackups()).entries.length > 0;
}

/**
 * What the account holds for `forWalletAddress` (for display): `unidentified` is a
 * pre-2026-10-17 primary that names no wallet — possibly this wallet's backup, unprovable.
 */
export async function cloudBackupStatus(forWalletAddress: string): Promise<WalletBackupStatus> {
    forWalletAddress = await backupIdentity(forWalletAddress);
    return walletBackupStatus({
        address: forWalletAddress,
        primaryRaw: await retrieveSynced(STORE_KEY),
        walletKeyRaw: await retrieveSynced(walletBackupKey(forWalletAddress)),
    });
}

/** Which wallet the cloud account's primary backup is for, when the blob says; null when none or unknown. */
export async function cloudBackupWalletAddress(): Promise<string | null> {
    return backupOwnerOf(await retrieveSynced(STORE_KEY).catch(() => null));
}

/**
 * Delete a wallet's cloud backup: its own key, and the primary only when the primary names this
 * wallet. Another wallet's backup — or a primary that names no wallet, which may be another
 * wallet's only backup — is never deleted; `keptUnidentifiedBackup` says one was left.
 * Without an address nothing can be tied to this wallet, so nothing is deleted: a backup that is
 * there is reported as kept.
 */
export async function deleteCloudBackup(forWalletAddress?: string): Promise<{ deletedKeys: string[]; keptUnidentifiedBackup: boolean }> {
    // Google Drive (Android app and web app) is read only while signed in; signed out, every read is
    // empty, so the plan below would delete nothing and report success. Refuse instead.
    if ((Platform.OS === 'web' || Platform.OS === 'android') && !(await isSyncAvailable())) throw new Error('cloud_sign_in_required');
    if (!forWalletAddress || !forWalletAddress.trim()) {
        const primary = await retrieveSynced(STORE_KEY);
        return { deletedKeys: [], keptUnidentifiedBackup: !!primary };
    }
    forWalletAddress = await backupIdentity(forWalletAddress);
    const plan = backupKeysToDelete({
        address: forWalletAddress,
        primaryRaw: await retrieveSynced(STORE_KEY),
        walletKeyRaw: await retrieveSynced(walletBackupKey(forWalletAddress)),
    });
    for (const key of plan.keys) await deleteSynced(key);
    securityLog.log('CloudBackupV2', `Cloud backup deleted (${plan.keys.length} key${plan.keys.length === 1 ? '' : 's'}${plan.keptUnidentifiedPrimary ? '; an unidentified backup was kept' : ''})`);
    return { deletedKeys: plan.keys, keptUnidentifiedBackup: plan.keptUnidentifiedPrimary };
}

// =============================================================================
// RE-WRAP: strengthen an older Google Drive backup
// =============================================================================

/**
 * Whether the wallet's Google Drive backup should be re-wrapped now (asked at every unlock).
 * iPhone (iCloud Keychain) never is. When Drive can be read without a sign-in prompt, the blob
 * itself decides (a version-2 envelope is due); otherwise what this device recorded decides: a
 * Drive backup made or restored here that is not known to be the strong (version-3) one is due.
 * Never throws; never opens a sign-in.
 */
export async function driveBackupRewrapDue(forWalletAddress: string): Promise<boolean> {
    if (!backupLivesInDrive() || !isCloudKeychainAvailable()) return false;
    try {
        const identity = (await backupIdentity(forWalletAddress)).toLowerCase();
        if (await isSyncAvailable().catch(() => false)) {
            try {
                const plan = rewrapPlan({
                    address: identity,
                    primaryRaw: await retrieveSynced(STORE_KEY),
                    walletKeyRaw: await retrieveSynced(walletBackupKey(identity)),
                });
                if (plan.key !== null && !plan.due) await markDriveBackupStrong(identity);
                return plan.due;
            } catch {
                // Drive unreachable right now: fall through to what this device recorded.
            }
        }
        const enabled = await AsyncStorage.getItem(CLOUD_BACKUP_ENABLED_KEY);
        const strong = await AsyncStorage.getItem(DRIVE_BACKUP_STRONG_MARK);
        return enabled === 'true' && strong !== identity;
    } catch {
        return false;
    }
}

export type RewrapResult = 'rewrapped' | 'not_needed';

/**
 * Re-wrap this wallet's older Google Drive backup under `newPassword` (the Drive rule: 10+
 * characters, not only digits) with the memory-hard KDF.
 *
 * The seed comes from this device's secure storage (a biometric read), never from the old blob,
 * and the old blob is replaced only after the new one is proven restorable:
 *  1. the new envelope is written to a staging key, read back byte for byte and decrypted with
 *     `newPassword` to this wallet's own seed;
 *  2. only then is it written over the old blob (or, for a blob that names no wallet, beside it
 *     under this wallet's own key), read back and compared byte for byte;
 *  3. if that final step fails, the old blob is written back, so the person is never left
 *     without a restorable backup. The staging copy is removed at the end.
 */
export async function rewrapCloudBackup(newPassword: string, biometricAction?: BiometricAction): Promise<RewrapResult> {
    if (!backupLivesInDrive()) return 'not_needed';
    assertDriveBackupPassword(newPassword);
    if (!isCloudKeychainAvailable()) {
        throw new Error('Cloud keychain native module is not linked. Rebuild the native app.');
    }

    return await withBiometricAction(translate('biometricPrompts.confirmCloudBackup', 'Confirm cloud backup'), async (biometricAction) => {
        assertBiometricAction(biometricAction);
        // Sign in first, so every read below is of the account the writes land on.
        if (!(await signInForRecovery())) throw new Error('Sign in to Google Drive to back up this wallet.');

        const { payload, rootEvm, mnemonic } = await buildBackupPayload(biometricAction);
        const identity = rootEvm.toLowerCase();
        const readPlan = async () => rewrapPlan({
            address: identity,
            primaryRaw: await retrieveSynced(STORE_KEY),
            walletKeyRaw: await retrieveSynced(walletBackupKey(identity)),
        });
        const plan = await readPlan();
        if (!plan.due || plan.key === null) {
            if (plan.key !== null) await markDriveBackupStrong(identity);
            return 'not_needed' as const;
        }
        const targetKey = plan.key;

        const scrypt = await driveScrypt();
        const stored: StoredBackup = { ...(await encryptDriveBackupEnvelope(payload, newPassword, { scrypt })), wallet_address: identity };
        const raw = JSON.stringify(stored);
        const stagingKey = rewrapStagingKey(identity);
        const dropStaging = () => deleteSynced(stagingKey).catch((err) => {
            securityLog.warn('CloudBackupV2', `Re-wrap staging copy not removed: ${err instanceof Error ? err.message : String(err)}`);
        });

        // 1. Write the new backup beside the old one and prove it restores.
        await storeSynced(stagingKey, raw);
        const staged = await retrieveSynced(stagingKey);
        let stagedRestores = false;
        if (staged === raw && (await verifySync(stagingKey))) {
            const check = await decryptBackupEnvelope(JSON.parse(staged) as StoredBackup, newPassword, { scrypt }).catch(() => null);
            stagedRestores = check?.mnemonic === mnemonic;
        }
        if (!stagedRestores) {
            await dropStaging();
            throw new Error('Backup did not land in the cloud-synced keychain. The previous backup is unchanged.');
        }

        // 2. Replace the old blob (re-read now: the plan must still hold, and the old bytes are
        //    what a rollback writes back).
        const current = await readPlan();
        if (current.key !== targetKey || !current.due) {
            await dropStaging();
            throw new Error('The cloud backup changed during the update. Try again.');
        }
        const oldRaw = plan.replaces ? await retrieveSynced(targetKey) : null;
        let replaced = false;
        try {
            await storeSynced(targetKey, raw);
            replaced = (await retrieveSynced(targetKey)) === raw && (await verifySync(targetKey));
        } catch {
            replaced = false;
        }
        if (!replaced) {
            // 3. Put the old backup back; never leave the key holding something unproven.
            if (oldRaw !== null) {
                await storeSynced(targetKey, oldRaw).catch((err) => {
                    securityLog.error('CloudBackupV2', `Re-wrap rollback failed; the verified new backup stays at its staging key: ${err instanceof Error ? err.message : String(err)}`);
                });
            } else {
                await deleteSynced(targetKey).catch(() => undefined);
            }
            if (oldRaw === null || (await retrieveSynced(targetKey).catch(() => null)) === oldRaw) await dropStaging();
            throw new Error('Backup did not land in the cloud-synced keychain. The previous backup is unchanged.');
        }

        await dropStaging();
        await recordBackupMadeNow(identity);
        await markDriveBackupStrong(identity);
        securityLog.log('CloudBackupV2', `Drive backup re-wrapped with scrypt (${targetKey === STORE_KEY ? 'primary' : 'own key'}${plan.replaces ? '' : ', unidentified primary kept'})`);
        return 'rewrapped' as const;
    }, biometricAction);
}
