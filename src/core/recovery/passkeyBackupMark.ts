/**
 * The web app's passkey backup of a wallet: the seed sealed under the passkey's secret and the PIN,
 * stored by Provian. This device records which wallet it is known to hold one for (the wallet's
 * address, lowercase; not sensitive), so the backup gate and Backup & Recovery count it as that
 * wallet's backup. It is recorded when a passkey backup is made here, and when a wallet is restored
 * from its passkey backup (which proves the backup exists).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { BACKUP_SKIPPED_KEY } from './phraseBackup';

export const PASSKEY_BACKUP_MARK = '@provian_web_passkey_backup_v1';

export async function markPasskeyBackup(address: string): Promise<void> {
    await AsyncStorage.setItem(PASSKEY_BACKUP_MARK, address.toLowerCase());
    await AsyncStorage.setItem(BACKUP_SKIPPED_KEY, 'false');
}

export async function hasPasskeyBackupMark(address: string): Promise<boolean> {
    const value = await AsyncStorage.getItem(PASSKEY_BACKUP_MARK);
    return value !== null && value === address.toLowerCase();
}
