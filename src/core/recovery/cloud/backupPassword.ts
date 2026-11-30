/**
 * The password rule for a backup stored in Google Drive (the Android app and the web app).
 *
 * A Drive backup sits in the Google account's app-data folder, so anyone who gets into that
 * Google account can copy the ciphertext and guess passwords offline, as fast as their hardware
 * allows. A new Drive backup therefore needs a password of at least 10 characters that is not
 * just digits, and its key is derived with a memory-hard function (cloudBackupEnvelope.ts).
 *
 * Restoring stays permissive: an existing backup made with an older, shorter password (a 6-digit
 * PIN included) always restores. iCloud Keychain backups on iPhone keep their own rule.
 *
 * One validator for both the Android and the web screens, so the two can never disagree.
 */

export const DRIVE_BACKUP_PASSWORD_MIN_LENGTH = 10;
export const BACKUP_PASSWORD_MAX_LENGTH = 64;

export type DriveBackupPasswordProblem = 'too_short' | 'all_digits' | 'too_long';

/**
 * Decimal digits as phone keyboards type them (ASCII, Arabic-Indic, Extended Arabic-Indic,
 * Devanagari, fullwidth), plus the spaces and separators people put inside a number, a phone
 * number or a date. A password made only of these, with at least one digit, is numeric.
 */
const DIGIT = /[0-9٠-٩۰-۹०-९０-９]/;
const NUMERIC_ONLY = /^[0-9٠-٩۰-۹०-९０-９\s\-./,]+$/;

/** Length in characters as a person counts them (code points, not UTF-16 units). */
function characterCount(value: string): number {
    return Array.from(value).length;
}

/** What is wrong with `password` as a NEW Drive backup password, or null when it is acceptable. */
export function driveBackupPasswordProblem(password: string): DriveBackupPasswordProblem | null {
    if (typeof password !== 'string' || characterCount(password) < DRIVE_BACKUP_PASSWORD_MIN_LENGTH) return 'too_short';
    if (password.length > BACKUP_PASSWORD_MAX_LENGTH) return 'too_long';
    if (DIGIT.test(password) && NUMERIC_ONLY.test(password)) return 'all_digits';
    return null;
}

export class DriveBackupPasswordError extends Error {
    readonly code = 'DRIVE_BACKUP_PASSWORD_RULE' as const;
    constructor(readonly problem: DriveBackupPasswordProblem) {
        super(problem === 'too_short'
            ? `A Google Drive backup password needs at least ${DRIVE_BACKUP_PASSWORD_MIN_LENGTH} characters`
            : problem === 'too_long'
                ? `A backup password has at most ${BACKUP_PASSWORD_MAX_LENGTH} characters`
                : 'A Google Drive backup password cannot be only digits');
        this.name = 'DriveBackupPasswordError';
    }
}

/** Throws DriveBackupPasswordError when `password` fails the new Drive backup rule. */
export function assertDriveBackupPassword(password: string): void {
    const problem = driveBackupPasswordProblem(password);
    if (problem) throw new DriveBackupPasswordError(problem);
}

/** The i18n key that explains a problem to the person (driveBackup.* keys, shared by both screens). */
export function driveBackupPasswordProblemKey(problem: DriveBackupPasswordProblem):
    'driveBackup.errorTooShort' | 'driveBackup.errorAllDigits' | 'driveBackup.errorTooLong' {
    return problem === 'too_short' ? 'driveBackup.errorTooShort'
        : problem === 'all_digits' ? 'driveBackup.errorAllDigits'
            : 'driveBackup.errorTooLong';
}
