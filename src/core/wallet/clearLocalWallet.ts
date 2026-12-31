/**
 * Clears this device's (or this browser's) copy of the wallet: the seed and its caches, the
 * relay credentials, every app setting, and in a browser the passkey + PIN vault and the Google
 * Drive sign-in. Nothing off the device is touched: the relay account, the cloud backups and the
 * passkey in the person's passkey manager all stay.
 *
 * The owner's PEs are never lost to a wipe. The PE store and this device's identity in the PE chain
 * (the device key that signs it) are kept, on the phone and in a browser alike, so a wallet set up
 * here later continues the same chain.
 *
 * What runs in memory goes too: the PE meter is stopped before anything is cleared (so it cannot
 * write the old wallet's state back), the app store is reset to a fresh install's values (so the
 * old wallet's queue and signing preferences are not persisted again), and the cached HMAC key is
 * forgotten (so settings written next are signed with the new key, not the deleted one).
 *
 * Every step is attempted even when an earlier one fails, so one item that is already gone never
 * leaves the rest behind. A step that fails is reported: the wipe rejects with
 * LocalWipeIncompleteError naming it, and the screen tells the person rather than claim success.
 *
 * Used by Delete All Data (after it deletes the account and, if asked, the cloud backup) and by
 * the web lock screen's "Remove this wallet from this browser".
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import WalletCreationService from './WalletCreationService';
import { clearBiometricFallback } from '../security/requireBiometric';
import { forgetHmacKey } from '../security/hmacAsyncStorage';
import { disposeMeterForWipe } from '../meter/phoneMeterRuntime';
import { receiptStore } from '../receipts/receiptStore';
import RelayAPIService from '../../services/RelayAPIService';
import { useWalletStore } from '../../store/walletStore';
import { captureKeptWebItems, wipeWebStorage } from '../../platform/wipeWebStorage';

/**
 * Provian SecureStore keys not covered by the typed services below. If a new key is added, append
 * it here AND call its owning module's delete helper in clearLocalWallet.
 */
const OTHER_SECURE_STORE_KEYS = [
    'provian_device_key',
    'provian_signing_key',
    'provian_encryption_key',
    'provian_recovery_key',
    'provian_session_token',
    'provian_hmac_storage_key',
] as const;

/** The wipe ran every step, and these failed. */
export class LocalWipeIncompleteError extends Error {
    constructor(readonly failedSteps: readonly string[]) {
        super(`local_wipe_incomplete:${failedSteps.join(',')}`);
        this.name = 'LocalWipeIncompleteError';
    }
}

export async function clearLocalWallet(): Promise<void> {
    const failed: string[] = [];
    const attempt = async (step: string, run: () => unknown): Promise<void> => {
        try {
            await run();
        } catch (err) {
            failed.push(step);
            console.warn(`[clearLocalWallet] ${step} failed (continuing):`, err);
        }
    };

    // The meter first: nothing may write the old wallet's chain state back while it is cleared.
    await attempt('meter', () => disposeMeterForWipe());
    // The seed (MNEMONIC + MASTER_SEED), the derivation version and the chain-address caches.
    await attempt('seed', () => WalletCreationService.getInstance().deleteWallet());
    // A fresh wallet starts in normal (hardware-biometric) mode.
    await attempt('biometricFallback', () => clearBiometricFallback());
    for (const key of OTHER_SECURE_STORE_KEYS) {
        await attempt(`secure:${key}`, () => SecureStore.deleteItemAsync(key));
    }
    // Work receipt drafts: client names, notes and link keys, with the key that opens them.
    await attempt('receipts', () => receiptStore().clear());
    // The relay credentials (SecureStore and the service's in-memory copy).
    await attempt('relayCredentials', () => RelayAPIService.clearRelayCredentials());
    // The HMAC key's durable copy went with the secure-store keys above; drop the cached copy too.
    forgetHmacKey();
    // The app store back to a fresh install's values before its storage is cleared, so its
    // persistence never writes the old wallet's queue or settings back.
    await attempt('appStore', () => useWalletStore.getState().resetAfterWipe());
    // Every remaining app setting. After the helpers above, since some write final-state markers.
    // In a browser this storage also holds the device's identity in the PE chain: kept, as on a phone.
    const restoreKept = captureKeptWebItems();
    await attempt('appSettings', () => AsyncStorage.clear());
    await attempt('keptItems', () => restoreKept());
    // Browser: the vault and its seed, the secure-store items, the Drive sign-in (the PE store and
    // the device identity stay).
    await attempt('browserStorage', () => wipeWebStorage());

    if (failed.length > 0) throw new LocalWipeIncompleteError(failed);
}
