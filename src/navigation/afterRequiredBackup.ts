/**
 * Where a wallet goes once the backup it owed is done: the app, unless the Terms of Service or the
 * Privacy Policy changed since this install accepted them. The unlock gate shows the required backup
 * before that review, so finishing the backup must lead on to the review, never past it.
 */
import { legalReviewRequired, type LegalAcceptanceRecord } from '../core/legal/legalAcceptance';

export type AfterBackupState =
    | { index: 0; routes: [{ name: 'Consent'; params: { review: true } }] }
    | { index: 0; routes: [{ name: 'MainTabs' }] };

export function routeAfterRequiredBackup(record: LegalAcceptanceRecord | null | undefined): AfterBackupState {
    return legalReviewRequired(record)
        ? { index: 0, routes: [{ name: 'Consent', params: { review: true } }] }
        : { index: 0, routes: [{ name: 'MainTabs' }] };
}
