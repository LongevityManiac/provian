/**
 * Clears this device's (or this browser's) copy of the wallet: the seed and its caches, the
 * relay credentials, every app setting, and in a browser the passkey + PIN vault, the device key
 * and the Google Drive sign-in. Nothing off the device is touched: the relay account, the cloud
 * backups and the passkey in the person's passkey manager all stay. Each step is best effort, so
 * one item that is already gone never leaves the rest behind.
 *
 * Used by Delete All Data (after it deletes the account and, if asked, the cloud backup) and by
 * the web lock screen's "Remove this wallet from this browser".
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import WalletCreationService from './WalletCreationService';
import { clearBiometricFallback } from '../security/requireBiometric';
import RelayAPIService from '../../services/RelayAPIService';
import { wipeWebStorage } from '../../platform/wipeWebStorage';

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

export async function clearLocalWallet(): Promise<void> {
    // The seed (MNEMONIC + MASTER_SEED), the derivation version and the chain-address caches.
    try {
        await WalletCreationService.getInstance().deleteWallet();
    } catch (err) {
        console.warn('[clearLocalWallet] Wallet wipe failed (continuing):', err);
    }
    // A fresh wallet starts in normal (hardware-biometric) mode.
    await clearBiometricFallback().catch(() => undefined);
    for (const key of OTHER_SECURE_STORE_KEYS) {
        await SecureStore.deleteItemAsync(key).catch(() => undefined);
    }
    // The relay credentials (SecureStore and the service's in-memory copy).
    await RelayAPIService.clearRelayCredentials().catch(() => undefined);
    // Every remaining app setting. After the helpers above, since some write final-state markers.
    await AsyncStorage.clear();
    // Browser: the vault and its seed, the secure-store items, the device key, the Drive sign-in.
    await wipeWebStorage();
}
