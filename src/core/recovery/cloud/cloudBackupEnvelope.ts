/**
 * cloudBackupEnvelope - the pure crypto seam of the cloud backup.
 *
 * Everything in this file is deliberately dependency-light (noble libs only,
 * no react-native / SeedManager / native-sync imports) so the encrypt →
 * decrypt round trip — including the legacy 100K-iteration, 6-digit-PIN
 * envelopes — is testable directly. CloudBackupV2.ts owns the device I/O
 * (biometric session, keychain sync, verification) and consumes this module.
 *
 * Two envelope versions, selected by the envelope's own fields, never by guessing:
 *  - version 2: PBKDF2-HMAC-SHA256 → AES-256-GCM, all binary fields hex. iCloud Keychain
 *    backups on iPhone are still written this way (any password of 6+ characters), and every
 *    older Google Drive backup is one. `iterations` is recorded since the 600K bump; a blob
 *    without it is a 100K blob. A legacy 6-digit PIN is simply a short password to the KDF, so
 *    old blobs decrypt unchanged — forever.
 *  - version 3: the Google Drive backup (Android app and web app). The key is derived with
 *    scrypt (memory-hard, 64 MiB at the parameters below) and the envelope records the KDF and
 *    its parameters in `kdf`; the password must meet the Drive rule (backupPassword.ts).
 */

import { pbkdf2Async } from '@noble/hashes/pbkdf2';
import { scryptAsync } from '@noble/hashes/scrypt';
import { sha256 } from '@noble/hashes/sha256';
import { gcm } from '@noble/ciphers/aes';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import type { HumanAccountSelection } from '../../recourse/human-account';
import { assertDriveBackupPassword } from './backupPassword';

export interface CloudBackupPayload {
    /** The BIP-39 mnemonic - the seed material required to restore the wallet */
    mnemonic: string;
    wallet_address: string;
    /** Encrypted alongside the seed, never placed in cloud metadata. */
    recourse_account?: HumanAccountSelection;
    chain_ids: number[];
    created_at: string;
    device_info: {
        platform: 'ios' | 'android';
        attestation_tier: string;
    };
}

/**
 * Serialized format stored in SecureStore.
 * All binary fields are hex-encoded for safe JSON serialization.
 *
 * `iterations` is optional. New backups (chunk-i and later) write it.
 * Legacy backups created without it are decrypted with
 * LEGACY_PBKDF2_ITERATIONS so existing users keep working after the
 * iteration bump.
 */
export interface StoredBackupV2 {
    version: 2;
    salt: string;       // 32 bytes hex
    nonce: string;      // 12 bytes hex
    ciphertext: string; // AES-256-GCM output hex (includes 16-byte auth tag)
    iterations?: number; // PBKDF2 iteration count used for this backup
    /**
     * The backed-up wallet's EVM address, in clear (public material), so a device can tell
     * WHOSE backup the cloud account holds without the password — the guard that stops a
     * second wallet on the same account from silently replacing the first's only cloud
     * recovery (2026-10-17). Absent on backups written before then.
     */
    wallet_address?: string;
}

/** The memory-hard key derivation a version-3 (Google Drive) envelope records. */
export interface ScryptKdfParams {
    name: 'scrypt';
    /** CPU/memory cost, a power of two. */
    N: number;
    /** Block size. Memory used is 128 * N * r bytes. */
    r: number;
    /** Parallelism. */
    p: number;
    /** Derived key length: always 32 (AES-256). */
    dkLen: number;
}

/** A Google Drive backup: scrypt → AES-256-GCM, all binary fields hex. */
export interface StoredBackupV3 {
    version: 3;
    kdf: ScryptKdfParams;
    salt: string;       // 32 bytes hex
    nonce: string;      // 12 bytes hex
    ciphertext: string; // AES-256-GCM output hex (includes 16-byte auth tag)
    /** The backed-up wallet's EVM address, in clear (public material), as in version 2. */
    wallet_address?: string;
}

/** Any cloud backup envelope this app reads. */
export type StoredBackup = StoredBackupV2 | StoredBackupV3;

/**
 * scrypt parameters for new Google Drive backups: N = 2^16, r = 8 → 128 * 65536 * 8 bytes =
 * 64 MiB per guess, p = 1. Every password guess costs that memory, which is what takes offline
 * guessing on GPUs from billions of guesses per second down to thousands.
 */
export const DRIVE_BACKUP_KDF: Readonly<ScryptKdfParams> = Object.freeze({ name: 'scrypt', N: 2 ** 16, r: 8, p: 1, dkLen: 32 });

/** Bounds a version-3 envelope's recorded parameters must fall in (unknown = block). */
const SCRYPT_MIN_MEMORY_BYTES = 64 * 1024 * 1024;
const SCRYPT_MAX_MEMORY_BYTES = 1024 * 1024 * 1024;
const SCRYPT_MAX_P = 16;

/**
 * A scrypt implementation: @noble/hashes by default (fast under a JIT: browsers, Node), or the
 * Android app's native one (driveScrypt.ts), which Hermes needs to finish in about a second.
 */
export type ScryptImplementation = (
    password: Uint8Array,
    salt: Uint8Array,
    params: { N: number; r: number; p: number; dkLen: number },
) => Promise<Uint8Array>;

export const nobleScrypt: ScryptImplementation = (password, salt, params) =>
    scryptAsync(password, salt, {
        N: params.N, r: params.r, p: params.p, dkLen: params.dkLen,
        maxmem: SCRYPT_MAX_MEMORY_BYTES + 1024 * 1024,
    });

export interface EnvelopeKdfOptions {
    /** The scrypt implementation for a version-3 envelope; defaults to @noble/hashes. */
    scrypt?: ScryptImplementation;
}

/** The recorded scrypt parameters, when they are ones this app derives with; null otherwise. */
export function acceptedScryptParams(kdf: unknown): ScryptKdfParams | null {
    if (!kdf || typeof kdf !== 'object') return null;
    const { name, N, r, p, dkLen } = kdf as Record<string, unknown>;
    if (name !== 'scrypt') return null;
    if (typeof N !== 'number' || typeof r !== 'number' || typeof p !== 'number' || typeof dkLen !== 'number') return null;
    if (![N, r, p, dkLen].every(v => Number.isSafeInteger(v) && v > 0)) return null;
    if (N < 2 || (N & (N - 1)) !== 0) return null;
    const memory = 128 * N * r;
    if (memory < SCRYPT_MIN_MEMORY_BYTES || memory > SCRYPT_MAX_MEMORY_BYTES) return null;
    if (p > SCRYPT_MAX_P || dkLen !== 32) return null;
    return { name: 'scrypt', N, r, p, dkLen };
}

/** Whether a stored envelope's version is one this app reads (2 or 3). */
export function isKnownBackupVersion(version: unknown): version is 2 | 3 {
    return version === 2 || version === 3;
}

/**
 * PBKDF2-HMAC-SHA256 iteration count for new backups. Bumped from 100K to
 * 600K (chunk-i, audit H-2) to match the OWASP Password Storage Cheat
 * Sheet recommendation for PBKDF2-SHA256, so exfiltration of the cloud
 * blob from a compromised iCloud or Google account is not trivially
 * brute-forceable on consumer GPU.
 */
export const PBKDF2_ITERATIONS = 600_000;

/**
 * Legacy PBKDF2 iteration count used by backups created before chunk-i.
 * Read path falls back to this value when the stored envelope has no
 * `iterations` field. Do not encrypt new blobs with this count.
 */
export const LEGACY_PBKDF2_ITERATIONS = 100_000;

export const SALT_LENGTH = 32;
export const NONCE_LENGTH = 12;
export const MIN_PIN_LENGTH = 6;

/**
 * Validate a backup password at its most permissive: 6 characters. This is the rule for
 * RESTORING any backup (legacy 6-digit PINs remain valid inputs here forever) and for the iCloud
 * Keychain backup on iPhone. A NEW Google Drive backup has a stricter rule
 * (assertDriveBackupPassword in backupPassword.ts), enforced by encryptDriveBackupEnvelope.
 */
export function validatePin(pin: string): void {
    if (!pin || pin.length < MIN_PIN_LENGTH) {
        throw new Error(`Backup password must be at least ${MIN_PIN_LENGTH} characters`);
    }
}

/**
 * Derive a 32-byte AES key from the backup password using PBKDF2-HMAC-SHA256.
 *
 * The iteration count is supplied per-call so that decrypting a legacy
 * blob can use LEGACY_PBKDF2_ITERATIONS while new encryption uses the
 * current PBKDF2_ITERATIONS. Uses the async variant so the 600K-iteration
 * derivation yields to the event loop instead of freezing the JS thread
 * for the full multi-second (older devices: multi-minute) run.
 */
export async function deriveKey(
    pin: string,
    salt: Uint8Array,
    iterations: number,
): Promise<Uint8Array> {
    const encoder = new TextEncoder();
    return pbkdf2Async(sha256, encoder.encode(pin), salt, {
        c: iterations,
        dkLen: 32,
    });
}

function randomBytes(length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
}

/**
 * Encrypt a backup payload into the version-2 envelope with a fresh salt and nonce at the
 * current PBKDF2 iteration count. The iCloud Keychain backup on iPhone; never a new Google Drive
 * backup (encryptDriveBackupEnvelope).
 */
export async function encryptBackupEnvelope(
    payload: CloudBackupPayload,
    pin: string,
): Promise<StoredBackupV2> {
    validatePin(pin);

    const salt = randomBytes(SALT_LENGTH);
    const nonce = randomBytes(NONCE_LENGTH);
    const key = await deriveKey(pin, salt, PBKDF2_ITERATIONS);

    const encoder = new TextEncoder();
    const plaintext = encoder.encode(JSON.stringify(payload));

    const cipher = gcm(key, nonce);
    const ciphertext = cipher.encrypt(plaintext);

    return {
        version: 2,
        salt: bytesToHex(salt),
        nonce: bytesToHex(nonce),
        ciphertext: bytesToHex(ciphertext),
        iterations: PBKDF2_ITERATIONS,
    };
}

/**
 * Encrypt a Google Drive backup (Android app, web app): a version-3 envelope whose key is derived
 * with scrypt at DRIVE_BACKUP_KDF, recorded in the envelope. Refuses a password that fails the
 * Drive rule (at least 10 characters, not only digits).
 */
export async function encryptDriveBackupEnvelope(
    payload: CloudBackupPayload,
    password: string,
    options: EnvelopeKdfOptions = {},
): Promise<StoredBackupV3> {
    assertDriveBackupPassword(password);

    const salt = randomBytes(SALT_LENGTH);
    const nonce = randomBytes(NONCE_LENGTH);
    const kdf: ScryptKdfParams = { ...DRIVE_BACKUP_KDF };
    const key = await (options.scrypt ?? nobleScrypt)(new TextEncoder().encode(password), salt, kdf);
    if (key.length !== 32) throw new Error('scrypt_key_length');

    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    const ciphertext = gcm(key, nonce).encrypt(plaintext);
    key.fill(0);

    return {
        version: 3,
        kdf,
        salt: bytesToHex(salt),
        nonce: bytesToHex(nonce),
        ciphertext: bytesToHex(ciphertext),
    };
}

/**
 * Decrypt a stored envelope, by its own fields:
 *  - version 2: PBKDF2 at the recorded iteration count; legacy blobs without one fall back to
 *    LEGACY_PBKDF2_ITERATIONS;
 *  - version 3: the recorded scrypt parameters, refused outright when they are not ones this
 *    app derives with (an unknown KDF or out-of-range parameters is never guessed at).
 *
 * @throws If the password is wrong (GCM auth tag mismatch), the ciphertext was tampered with,
 *         or the envelope's version or KDF is not one this app reads.
 */
export async function decryptBackupEnvelope(
    stored: StoredBackup,
    pin: string,
    options: EnvelopeKdfOptions = {},
): Promise<CloudBackupPayload> {
    const salt = hexToBytes(stored.salt);
    const nonce = hexToBytes(stored.nonce);
    const ciphertext = hexToBytes(stored.ciphertext);

    let key: Uint8Array;
    if (stored.version === 2) {
        const iterations = stored.iterations ?? LEGACY_PBKDF2_ITERATIONS;
        key = await deriveKey(pin, salt, iterations);
    } else if (stored.version === 3) {
        const kdf = acceptedScryptParams(stored.kdf);
        if (!kdf) throw new Error('backup_kdf_unsupported');
        key = await (options.scrypt ?? nobleScrypt)(new TextEncoder().encode(pin), salt, kdf);
    } else {
        throw new Error(`backup_version_unsupported: ${String((stored as { version?: unknown }).version)}`);
    }

    const decipher = gcm(key, nonce);
    const plaintext = decipher.decrypt(ciphertext);

    const decoder = new TextDecoder();
    return JSON.parse(decoder.decode(plaintext)) as CloudBackupPayload;
}
