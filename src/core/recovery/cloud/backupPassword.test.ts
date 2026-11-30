import { describe, expect, it } from 'vitest';
import {
    assertDriveBackupPassword,
    driveBackupPasswordProblem,
    DriveBackupPasswordError,
    DRIVE_BACKUP_PASSWORD_MIN_LENGTH,
} from './backupPassword';
import { validatePin } from './cloudBackupEnvelope';

describe('the Google Drive backup password rule', () => {
    it('is at least 10 characters and not only digits', () => {
        expect(DRIVE_BACKUP_PASSWORD_MIN_LENGTH).toBe(10);
        expect(driveBackupPasswordProblem('abcdefghij')).toBeNull();
        expect(driveBackupPasswordProblem('correct horse battery')).toBeNull();
        expect(driveBackupPasswordProblem('123456789a')).toBeNull();
        expect(driveBackupPasswordProblem('9 Lives and counting')).toBeNull();
    });

    it('RED: refuses a 9-character password', () => {
        expect(driveBackupPasswordProblem('abcdefghi')).toBe('too_short');
        expect(() => assertDriveBackupPassword('abcdefghi')).toThrow(DriveBackupPasswordError);
        expect(driveBackupPasswordProblem('')).toBe('too_short');
    });

    it('RED: refuses an all-numeric password, however long', () => {
        expect(driveBackupPasswordProblem('1234567890')).toBe('all_digits');
        expect(driveBackupPasswordProblem('12345678901234567890')).toBe('all_digits');
        expect(() => assertDriveBackupPassword('1234567890')).toThrow(/only digits/);
    });

    it('RED: refuses numbers typed on other keyboards or written as a phone number or date', () => {
        expect(driveBackupPasswordProblem('٠١٢٣٤٥٦٧٨٩')).toBe('all_digits');       // Arabic-Indic
        expect(driveBackupPasswordProblem('०१२३४५६७८९')).toBe('all_digits');       // Devanagari
        expect(driveBackupPasswordProblem('１２３４５６７８９０')).toBe('all_digits'); // fullwidth
        expect(driveBackupPasswordProblem('555-123-4567')).toBe('all_digits');
        expect(driveBackupPasswordProblem('12/05/1990 1')).toBe('all_digits');
        expect(driveBackupPasswordProblem('123 456 7890')).toBe('all_digits');
    });

    it('counts characters as people do (an emoji is one character)', () => {
        expect(driveBackupPasswordProblem('😀'.repeat(9))).toBe('too_short');
        expect(driveBackupPasswordProblem('😀'.repeat(10))).toBeNull();
    });

    it('RED: refuses more than 64 characters', () => {
        expect(driveBackupPasswordProblem('a'.repeat(64))).toBeNull();
        expect(driveBackupPasswordProblem('a'.repeat(65))).toBe('too_long');
    });

    it('restoring stays permissive: an old 6-digit PIN is still a valid restore input', () => {
        expect(() => validatePin('123456')).not.toThrow();
        expect(driveBackupPasswordProblem('123456')).toBe('too_short');
    });
});
