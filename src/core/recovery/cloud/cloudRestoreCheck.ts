/**
 * What the cloud restore screen shows first, decided from what the cloud actually answered.
 *
 * Google Drive (the Android app, the web app) is read only while a Google account is signed in;
 * signed out, the screen asks for the sign-in before reading anything. A read that fails — Drive
 * unreachable, a grant that was removed, a listing that errors — is `read_failed`: unknown, never
 * "no backup found", because a backup that could not be read may well be there. Only a read that
 * succeeded and found nothing is `not_found`.
 */
import type { CloudBackupEntry } from './cloudBackupSlots';

export type CloudRestoreCheck =
    | { kind: 'sign_in_required' }
    | { kind: 'read_failed'; reason: string }
    | { kind: 'not_found' }
    | { kind: 'found'; entries: CloudBackupEntry[] };

export interface CloudRestoreSource {
    /** Whether the backup lives in Google Drive and so needs a Google sign-in first. */
    usesDrive: boolean;
    isSignedIn(): Promise<boolean>;
    listBackups(): Promise<{ entries: CloudBackupEntry[] }>;
}

export async function checkCloudRestore(source: CloudRestoreSource): Promise<CloudRestoreCheck> {
    try {
        if (source.usesDrive && !(await source.isSignedIn())) return { kind: 'sign_in_required' };
        const { entries } = await source.listBackups();
        return entries.length === 0 ? { kind: 'not_found' } : { kind: 'found', entries };
    } catch (err) {
        return { kind: 'read_failed', reason: err instanceof Error ? err.message : String(err) };
    }
}
