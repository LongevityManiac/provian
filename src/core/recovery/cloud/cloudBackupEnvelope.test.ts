import { describe, expect, it, vi } from 'vitest';

import {
    acceptedScryptParams,
    decryptBackupEnvelope,
    encryptBackupEnvelope,
    encryptDriveBackupEnvelope,
    nobleScrypt,
    validatePin,
    DRIVE_BACKUP_KDF,
    LEGACY_PBKDF2_ITERATIONS,
    PBKDF2_ITERATIONS,
    type CloudBackupPayload,
    type ScryptImplementation,
    type StoredBackup,
    type StoredBackupV2,
    type StoredBackupV3,
} from './cloudBackupEnvelope';
import { DriveBackupPasswordError } from './backupPassword';

// Real 600K PBKDF2 and 64 MiB scrypt derivations: slow on a loaded machine, not stuck.
vi.setConfig({ testTimeout: 60_000 });

const PAYLOAD: CloudBackupPayload = {
    mnemonic: 'test test test test test test test test test test test junk',
    wallet_address: '0x1111111111111111111111111111111111111111',
    chain_ids: [8453, 42161, 10],
    created_at: '2026-01-01T00:00:00.000Z',
    device_info: { platform: 'ios', attestation_tier: 'hardware' },
};

/**
 * FROZEN legacy fixture: a pre-chunk-i envelope (no `iterations` field,
 * 100K PBKDF2 count) encrypted with the 6-digit PIN "123456" — the exact
 * class of blob live users still restore. Generated once from the original
 * derivation parameters and pinned as bytes, so this test proves the
 * current code decrypts yesterday's backups, not merely its own output.
 * Its plaintext is PAYLOAD above. Do not regenerate.
 */
const LEGACY_ENVELOPE: StoredBackup = {
    version: 2,
    salt: '0707070707070707070707070707070707070707070707070707070707070707',
    nonce: '090909090909090909090909',
    ciphertext:
        '7b3766003da09a0259ee052bb583af054deef4181975ba29ac947cba820fa2890148df10613fb34a0cf65e5fd392315e58f7860019c0778301a22fa63c6476acaec5000c8336ae13b712ede32347debbc327ff8aafab4d6803e7fb72c79ac95b03f2360c2593e1c568152205f61810792fbd3ccb9a1fb423a29ce965f7f6f3579b12fe0fb3b0fe7de70da5b889ec73e3ce7051c94d0e71549e5dcca8371dfedee238292423f2d1c95a21accfbacda4dc47f1052642b2d7af267942435792948d228f938f3626ec6a3ef3bbd0548913fc74b634900f8becda5be266c6315c806205fc2e37f5c486d145c165f1083de542f8302e533b843b1c9046cfe9fef37bae3812174c6407fb81cc16010d3e4e4ee95805a634379508ad472e2a',
};

describe('cloud backup envelope round trip', () => {
    it('keeps the active account and independent recovery generation inside authenticated ciphertext', async () => {
        const payload: CloudBackupPayload = { ...PAYLOAD, recourse_account: { rootAddress: PAYLOAD.wallet_address,
            evm: `0x${'22'.repeat(20)}`, sol: 'public-solana-account', generation: 1, recoveryGeneration: 2,
            recoveryCommitment: `0x${'33'.repeat(32)}`, requestId: `0x${'44'.repeat(32)}` } };
        const stored = await encryptBackupEnvelope(payload, '123456');
        expect(JSON.stringify(stored)).not.toContain('recourse_account');
        expect(await decryptBackupEnvelope(stored, '123456')).toEqual(payload);
        await expect(decryptBackupEnvelope({ ...stored, ciphertext: `00${stored.ciphertext.slice(2)}` }, '123456')).rejects.toThrow();
    });
    it('encrypts and decrypts with a long alphanumeric backup password', async () => {
        const stored = await encryptBackupEnvelope(PAYLOAD, 'correct horse battery staple 42');
        expect(stored.version).toBe(2);
        expect(stored.iterations).toBe(PBKDF2_ITERATIONS);

        const roundTripped = await decryptBackupEnvelope(stored, 'correct horse battery staple 42');
        expect(roundTripped).toEqual(PAYLOAD);
    });

    it('encrypts and decrypts with a legacy-style 6-digit PIN as the password', async () => {
        const stored = await encryptBackupEnvelope(PAYLOAD, '123456');
        const roundTripped = await decryptBackupEnvelope(stored, '123456');
        expect(roundTripped).toEqual(PAYLOAD);
    });

    it('decrypts the FROZEN legacy envelope (no iterations field, 100K count, 6-digit PIN)', async () => {
        // The envelope deliberately omits `iterations`; the decrypt path must
        // fall back to LEGACY_PBKDF2_ITERATIONS. Guard the fixture is really
        // exercising that branch:
        expect(LEGACY_ENVELOPE.iterations).toBeUndefined();
        expect(LEGACY_PBKDF2_ITERATIONS).toBe(100_000);

        const payload = await decryptBackupEnvelope(LEGACY_ENVELOPE, '123456');
        expect(payload).toEqual(PAYLOAD);
    });
});

describe('cloud backup envelope negative controls', () => {
    it('RED: a wrong password fails GCM auth instead of returning junk', async () => {
        const stored = await encryptBackupEnvelope(PAYLOAD, '123456');
        await expect(decryptBackupEnvelope(stored, '123457')).rejects.toThrow();
        // And the frozen legacy blob rejects a wrong PIN the same way.
        await expect(decryptBackupEnvelope(LEGACY_ENVELOPE, '654321')).rejects.toThrow();
    });

    it('RED: a tampered ciphertext fails GCM auth', async () => {
        const stored = await encryptBackupEnvelope(PAYLOAD, '123456');
        const flipped =
            (stored.ciphertext[0] === '0' ? '1' : '0') + stored.ciphertext.slice(1);
        await expect(
            decryptBackupEnvelope({ ...stored, ciphertext: flipped }, '123456'),
        ).rejects.toThrow();
    });

    it('RED: validatePin rejects passwords under 6 characters and empty strings', () => {
        expect(() => validatePin('12345')).toThrow(/at least 6 characters/);
        expect(() => validatePin('')).toThrow(/at least 6 characters/);
        // Control that the guard can admit: 6 chars passes.
        expect(() => validatePin('123456')).not.toThrow();
        expect(() => validatePin('a much longer alphanumeric passphrase')).not.toThrow();
    });
});

const DRIVE_PAYLOAD: CloudBackupPayload = { ...PAYLOAD, device_info: { platform: 'android', attestation_tier: 'hardware' } };

/**
 * FROZEN 600K fixture: a version-2 Google Drive envelope written at the 600K PBKDF2 count with
 * the 6-digit PIN "654321" (salt 0x0b * 32, nonce 0x0c * 12). Its plaintext is DRIVE_PAYLOAD.
 * Generated once with @noble/hashes and pinned as bytes. Do not regenerate.
 */
const LEGACY_600K_ENVELOPE: StoredBackupV2 = {
    version: 2,
    iterations: 600_000,
    salt: '0b'.repeat(32),
    nonce: '0c'.repeat(12),
    ciphertext:
        '890dfcdf86fd7c516b37a8bbde1c0a6e78ff3fcc987eda5efc0bc18f8019a62673c2c4dc5a19ef5bd0de57d082fce10c955d18f6e529926618860017e1856d5635fec714bb4c6c35200517041fdde9e12a765ef86d5bb0fe2989c18b07e9f8f6bfed977108c2777bf8684fb4ec4cbc375c2bb650963f5d1df7986cee3e2b1bd6b82e3ff5210c65d9ebe9dd7b954a2155dc893c8279f4e21220d5bf5593451ba9e3ba288244e98eede0ec9f58dfd9d1e55473e1ae703c8df09836997f6816d73aeedd375e6b41d91483dc46029a9f561a44a1151cb5b476aeffeaae92fc37089ff5075980376e03634444496d4908b6de2ee3af1b4a559164af3ae2b97842a11c35414881e3b9f71e3b06a3c63eba72f74c82fc656349af750d9fa9bc71813b',
};

/**
 * FROZEN version-3 fixture: scrypt N=2^16, r=8, p=1, password "drive backup 2026" (salt 0x0d * 32,
 * nonce 0x0e * 12). Its plaintext is DRIVE_PAYLOAD. The same key was derived by Node's native
 * scrypt and by the Android app's ProvianScrypt.java on a desktop JVM. Do not regenerate.
 */
const SCRYPT_ENVELOPE: StoredBackupV3 = {
    version: 3,
    kdf: { name: 'scrypt', N: 65536, r: 8, p: 1, dkLen: 32 },
    salt: '0d'.repeat(32),
    nonce: '0e'.repeat(12),
    ciphertext:
        'f36154225ff30b38b6b8d4a3ed419a26a2eea8468903231161d5ef69d775022d15e443830f2c43e3d6b2c140183e9a10fa8ec7f4141355f96de08cfe17ed7ab24ee4591d05bbb6e6be2a01367e1d821a46519c48faf58a06e44ae6fae063d10de74184b77e1cb52c3c7502e032c4555d7fe0e800474d7fd017cc9c05bc8954b8600026f9ca47f4efd82fd783e64d8c22d7cc864be88abf886a1e8b5763b52ba77d30929eac6589fbdc3e5f6aa3da06c951083297f0637ca8e53176f476cb64540c4608f0dfa5dafb16e989a6f29c260a8cb52c2a92463c1cc8b1558a90e901beea63e394fd43c1dd5abdf5d700a911f657c6d9f22756a324ba060603f9950ae9e6fdf06e89a987b9c2628f5e18fc8ca18e442141eed7fd9c584795dcaf0cc2',
};

describe('Google Drive envelope (version 3, scrypt)', () => {
    it('a new Drive blob records the memory-hard KDF parameters (64 MiB) and round-trips', async () => {
        const stored = await encryptDriveBackupEnvelope(DRIVE_PAYLOAD, 'correct horse battery');
        expect(stored.version).toBe(3);
        expect(stored.kdf).toEqual({ name: 'scrypt', N: 65536, r: 8, p: 1, dkLen: 32 });
        expect(stored.kdf).toEqual(DRIVE_BACKUP_KDF);
        expect(128 * stored.kdf.N * stored.kdf.r).toBeGreaterThanOrEqual(64 * 1024 * 1024);
        expect('iterations' in stored).toBe(false);
        expect(stored.salt).toHaveLength(64);
        expect(stored.nonce).toHaveLength(24);
        expect(JSON.stringify(stored)).not.toContain('test test');
        expect(await decryptBackupEnvelope(stored, 'correct horse battery')).toEqual(DRIVE_PAYLOAD);
        await expect(decryptBackupEnvelope(stored, 'correct horse batterz')).rejects.toThrow();
    });

    it('decrypts the FROZEN version-3 fixture', async () => {
        expect(await decryptBackupEnvelope(SCRYPT_ENVELOPE, 'drive backup 2026')).toEqual(DRIVE_PAYLOAD);
    });

    it('RED: a new Drive blob refuses an all-numeric or 9-character password', async () => {
        await expect(encryptDriveBackupEnvelope(DRIVE_PAYLOAD, '1234567890')).rejects.toBeInstanceOf(DriveBackupPasswordError);
        await expect(encryptDriveBackupEnvelope(DRIVE_PAYLOAD, '123456')).rejects.toBeInstanceOf(DriveBackupPasswordError);
        await expect(encryptDriveBackupEnvelope(DRIVE_PAYLOAD, 'abcdefghi')).rejects.toBeInstanceOf(DriveBackupPasswordError);
        // Control that the guard admits: 10 characters with a letter.
        await expect(encryptDriveBackupEnvelope(DRIVE_PAYLOAD, 'abcdefghij')).resolves.toMatchObject({ version: 3 });
    });

    it('uses the injected scrypt implementation (the Android native one)', async () => {
        const calls: Array<{ N: number; r: number; p: number }> = [];
        const spy: ScryptImplementation = async (pw, salt, params) => { calls.push(params); return nobleScrypt(pw, salt, params); };
        const stored = await encryptDriveBackupEnvelope(DRIVE_PAYLOAD, 'correct horse battery', { scrypt: spy });
        expect(await decryptBackupEnvelope(stored, 'correct horse battery', { scrypt: spy })).toEqual(DRIVE_PAYLOAD);
        expect(calls).toHaveLength(2);
        expect(calls[0]).toMatchObject({ N: 65536, r: 8, p: 1 });
    });
});

describe('every existing backup still restores, by its own fields', () => {
    it('decrypts the FROZEN 600K version-2 fixture with its 6-digit PIN', async () => {
        expect(await decryptBackupEnvelope(LEGACY_600K_ENVELOPE, '654321')).toEqual(DRIVE_PAYLOAD);
        await expect(decryptBackupEnvelope(LEGACY_600K_ENVELOPE, '654320')).rejects.toThrow();
    });

    it('decrypts the FROZEN 100K version-2 fixture (no iterations field) with its 6-digit PIN', async () => {
        expect(await decryptBackupEnvelope(LEGACY_ENVELOPE, '123456')).toEqual(PAYLOAD);
    });

    it('RED: the KDF is chosen by the envelope, never guessed: drop the 600K field and the right PIN fails', async () => {
        const { iterations: _dropped, ...without } = LEGACY_600K_ENVELOPE;
        await expect(decryptBackupEnvelope(without, '654321')).rejects.toThrow();
        const moved: StoredBackupV3 = { ...SCRYPT_ENVELOPE, kdf: { ...SCRYPT_ENVELOPE.kdf, N: 131072 } };
        await expect(decryptBackupEnvelope(moved, 'drive backup 2026')).rejects.toThrow();
    });

    it('RED: an unknown KDF, parameters outside the accepted range, or an unknown version are refused', async () => {
        const bad = (kdf: unknown) => ({ ...SCRYPT_ENVELOPE, kdf } as unknown as StoredBackupV3);
        await expect(decryptBackupEnvelope(bad({ name: 'argon2id', m: 65536, t: 3, p: 1 }), 'drive backup 2026')).rejects.toThrow(/backup_kdf_unsupported/);
        await expect(decryptBackupEnvelope(bad({ name: 'scrypt', N: 16384, r: 8, p: 1, dkLen: 32 }), 'drive backup 2026')).rejects.toThrow(/backup_kdf_unsupported/);
        await expect(decryptBackupEnvelope(bad({ name: 'scrypt', N: 65535, r: 8, p: 1, dkLen: 32 }), 'drive backup 2026')).rejects.toThrow(/backup_kdf_unsupported/);
        await expect(decryptBackupEnvelope(bad({ name: 'scrypt', N: 2 ** 24, r: 8, p: 1, dkLen: 32 }), 'drive backup 2026')).rejects.toThrow(/backup_kdf_unsupported/);
        await expect(decryptBackupEnvelope(bad({ name: 'scrypt', N: 65536, r: 8, p: 1, dkLen: 16 }), 'drive backup 2026')).rejects.toThrow(/backup_kdf_unsupported/);
        await expect(decryptBackupEnvelope(bad(undefined), 'drive backup 2026')).rejects.toThrow(/backup_kdf_unsupported/);
        const v4 = { ...SCRYPT_ENVELOPE, version: 4 } as unknown as StoredBackup;
        await expect(decryptBackupEnvelope(v4, 'drive backup 2026')).rejects.toThrow(/backup_version_unsupported/);
        // Control: the accepted parameters pass the same gate.
        expect(acceptedScryptParams(SCRYPT_ENVELOPE.kdf)).toEqual(SCRYPT_ENVELOPE.kdf);
    });
});
