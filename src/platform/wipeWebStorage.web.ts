/**
 * The local wipe's browser part (Delete All Data and "Remove this wallet from this browser"): the
 * passkey + PIN vault and the seed it holds, the secure-store items and the Google Drive sign-in.
 * (The relay deletes the account and the passkey backups it stores; the passkey itself stays in the
 * person's passkey manager, where they can remove it.)
 *
 * Kept, as on a phone: the owner's PE store (IndexedDB `meter:` records) and this browser's identity
 * in the PE chain — the device key that signs it and the browser key that seals it. A phone keeps
 * both through the same wipe (its PE store is in the document directory and its device key in the
 * Secure Enclave), so a wallet set up here later continues the same chain and nothing the owner's
 * PEs record is lost.
 *
 * In a browser the app settings (AsyncStorage) and the secure-store items share localStorage, and
 * clearing the settings clears all of it; captureKeptWebItems carries the kept items across.
 */
import { wipeVault } from './web/webVault';
import { clearWebSecureStoreItemsExcept, isKeptSecureStoreKey } from './web/secureStoreWeb';
import { idbClearExcept, DEVICE_KEY_ID } from './web/webKv';
import { signOut } from './web/googleDriveWeb';

/** IndexedDB records the wipe keeps: the PE store and the key that seals the kept secure-store items. */
const KEPT_IDB_PREFIXES = ['meter:'] as const;

/** Take the kept localStorage items now; the returned function puts them back after a clear. */
export function captureKeptWebItems(): () => void {
    const kept: Array<[string, string]> = [];
    for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (!key || !isKeptSecureStoreKey(key)) continue;
        const value = window.localStorage.getItem(key);
        if (value !== null) kept.push([key, value]);
    }
    return () => {
        for (const [key, value] of kept) window.localStorage.setItem(key, value);
    };
}

/** Rejects when IndexedDB refused the wipe, so the screen reports it instead of claiming success. */
export async function wipeWebStorage(): Promise<void> {
    wipeVault();
    clearWebSecureStoreItemsExcept();
    signOut();
    await idbClearExcept(KEPT_IDB_PREFIXES, [DEVICE_KEY_ID]);
}
