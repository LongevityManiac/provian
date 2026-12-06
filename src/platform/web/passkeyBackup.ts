/**
 * The passkey backup, browser side.
 *
 * Making one: the seed (and the wallet address it derives) is sealed with AES-256-GCM under
 *   HKDF(passkey PRF secret || PBKDF2(PIN, fresh salt)), info 'provian-passkey-backup-v1'
 * and sent to the relay with the passkey's public key and a fresh assertion of that passkey over
 * a relay challenge. Provian stores ciphertext it can never open.
 *
 * Only a passkey synced beyond this device can carry the backup: one kept on this device alone
 * (a security key, a Windows Hello passkey that does not sync) would be lost with the device,
 * taking the wallet and its backup together. The relay reads the backup-eligible and backed-up
 * flags from the assertion's signed authenticator data; this side checks the same flags first
 * so the person is told before anything is sent.
 *
 * Restoring on another computer: one passkey prompt (any Provian passkey on this site) signs the
 * relay's challenge AND yields the PRF secret; the relay checks the signature and returns the
 * envelope; the PIN opens it here. The passkey then becomes this browser's vault passkey too.
 */
import { pinKeyBytes, deriveAesKey, BACKUP_INFO, PIN_KDF_ITERATIONS, pinIsAcceptable } from './keyDerivation';
import { getPasskey, passkeyIsSynced, rpId, type PasskeyAssertion } from './passkey';
import { fromB64, fromB64Url, fromUtf8, open, seal, toB64, toB64Url, utf8 } from './webKv';
import { createVaultFromPasskey, noteVaultPasskeySynced, openVaultSecrets, PasskeyNoPrfError, readVault, vaultHasPrf, vaultHasPublicKey, vaultPasskeySynced } from './webVault';

export interface PasskeyBackupEnvelope {
    v: 1;
    kdf: 'pbkdf2-sha256+hkdf-sha256';
    iterations: number;
    pin_salt: string;
    iv: string;
    ct: string;
}

interface BackupPayload { v: 1; mnemonic: string; wallet_address: string; created_at: string }

const AAD = utf8('provian-passkey-backup-v1');

export class PasskeyBackupUnsupportedError extends Error {
    constructor() { super('passkey_prf_unsupported'); this.name = 'PasskeyBackupUnsupportedError'; }
}
export class PasskeyBackupWrongPinError extends Error {
    constructor() { super('wrong_pin'); this.name = 'PasskeyBackupWrongPinError'; }
}
/** The vault's passkey lives on this device only, so it cannot carry the wallet's backup. */
export class PasskeyNotSyncedError extends Error {
    constructor() { super('passkey_not_synced'); this.name = 'PasskeyNotSyncedError'; }
}

/**
 * True when this browser's vault can make a passkey backup: a PRF passkey whose public key it
 * knows, and not one the authenticator said lives on this device only.
 */
export function canMakePasskeyBackup(): boolean {
    return vaultHasPrf() && vaultHasPublicKey() && vaultPasskeySynced() !== false;
}

/** The vault's passkey is known to live on this device only (the screen says why there is no passkey backup). */
export function passkeyBackupRefusedAsDeviceBound(): boolean {
    return vaultHasPrf() && vaultPasskeySynced() === false;
}

/**
 * Ask the vault's passkey to sign a relay challenge for a backup. Call from the click (Safari
 * shows the passkey sheet only inside one) with a challenge fetched beforehand. Throws
 * PasskeyNotSyncedError when the answer says the passkey lives on this device only.
 */
export async function assertForBackup(challenge: string): Promise<PasskeyAssertion> {
    const record = readVault();
    if (!record) throw new Error('vault_missing');
    const assertion = await getPasskey({ allow: [fromB64Url(record.credentialId)], challenge: fromB64Url(challenge) });
    const synced = passkeyIsSynced(assertion.authenticatorData);
    noteVaultPasskeySynced(synced);
    if (!synced) throw new PasskeyNotSyncedError();
    return assertion;
}

export async function sealPasskeyBackup(prf: Uint8Array, pin: string, mnemonic: string, walletAddress: string): Promise<PasskeyBackupEnvelope> {
    if (!pinIsAcceptable(pin)) throw new Error('pin_invalid');
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const key = await deriveAesKey(prf, await pinKeyBytes(pin, salt), salt, BACKUP_INFO);
    const payload: BackupPayload = { v: 1, mnemonic, wallet_address: walletAddress.toLowerCase(), created_at: new Date().toISOString() };
    const sealed = await seal(key, utf8(JSON.stringify(payload)), AAD);
    return { v: 1, kdf: 'pbkdf2-sha256+hkdf-sha256', iterations: PIN_KDF_ITERATIONS, pin_salt: toB64(salt), iv: sealed.iv, ct: sealed.ct };
}

export async function openPasskeyBackup(prf: Uint8Array, pin: string, envelope: PasskeyBackupEnvelope): Promise<{ mnemonic: string; walletAddress: string }> {
    if (envelope?.v !== 1 || envelope.kdf !== 'pbkdf2-sha256+hkdf-sha256') throw new Error('passkey_backup_format_unknown');
    const salt = fromB64(envelope.pin_salt);
    const key = await deriveAesKey(prf, await pinKeyBytes(pin, salt, envelope.iterations), salt, BACKUP_INFO);
    let bytes: Uint8Array;
    try {
        bytes = await open(key, { iv: envelope.iv, ct: envelope.ct }, AAD);
    } catch {
        throw new PasskeyBackupWrongPinError();
    }
    const payload = JSON.parse(fromUtf8(bytes)) as BackupPayload;
    if (payload.v !== 1 || typeof payload.mnemonic !== 'string' || typeof payload.wallet_address !== 'string') throw new Error('passkey_backup_format_unknown');
    return { mnemonic: payload.mnemonic, walletAddress: payload.wallet_address };
}

export interface PasskeyBackupRelay {
    storePasskeyBackup(body: Record<string, unknown>): Promise<void>;
}

/**
 * Make (or refresh) the passkey backup of the open vault's wallet. `mnemonic` comes from the
 * caller's own seed read; it is sealed here and never leaves the browser in the clear. `proof` is
 * the vault passkey's assertion over a relay challenge (assertForBackup); the relay checks it
 * against the public key and refuses a passkey that is not synced.
 */
export async function makePasskeyBackup(relay: PasskeyBackupRelay, mnemonic: string, walletAddress: string, proof: PasskeyAssertion): Promise<void> {
    const secrets = openVaultSecrets();
    if (!secrets) throw new Error('vault_closed');
    if (!secrets.publicKeySpki || secrets.publicKeyAlgorithm === null) throw new Error('passkey_public_key_unavailable');
    if (toB64Url(proof.credentialId) !== secrets.credentialId) throw new Error('passkey_backup_wrong_passkey');
    if (!passkeyIsSynced(proof.authenticatorData)) throw new PasskeyNotSyncedError();
    const envelope = await sealPasskeyBackup(secrets.prf, secrets.pin, mnemonic, walletAddress);
    await relay.storePasskeyBackup({
        credential_id: secrets.credentialId,
        public_key_spki: secrets.publicKeySpki,
        public_key_alg: secrets.publicKeyAlgorithm,
        rp_id: rpId(),
        wallet_address: walletAddress.toLowerCase(),
        envelope,
        assertion: {
            credential_id: toB64Url(proof.credentialId),
            authenticator_data: toB64Url(proof.authenticatorData),
            client_data_json: toB64Url(proof.clientDataJSON),
            signature: toB64Url(proof.signature),
        },
    });
}

export interface PasskeyRestoreRelay {
    passkeyBackupChallenge(): Promise<string>;
    fetchPasskeyBackup(assertion: { credential_id: string; authenticator_data: string; client_data_json: string; signature: string }): Promise<{ wallet_address: string; envelope: Record<string, unknown>; public_key_spki?: string; public_key_alg?: number }>;
}

/** Ask for the passkey over a relay challenge (call from a click with a challenge fetched beforehand). */
export async function assertForRestore(challenge: string): Promise<PasskeyAssertion> {
    return getPasskey({ challenge: fromB64Url(challenge) });
}

export async function fetchAndOpenPasskeyBackup(
    relay: Pick<PasskeyRestoreRelay, 'fetchPasskeyBackup'>,
    assertion: PasskeyAssertion,
    pin: string,
): Promise<{ mnemonic: string; walletAddress: string; publicKey: { spki: string; algorithm: number } | null }> {
    if (!assertion.prf) throw new PasskeyBackupUnsupportedError();
    const backup = await relay.fetchPasskeyBackup({
        credential_id: toB64Url(assertion.credentialId),
        authenticator_data: toB64Url(assertion.authenticatorData),
        client_data_json: toB64Url(assertion.clientDataJSON),
        signature: toB64Url(assertion.signature),
    });
    const opened = await openPasskeyBackup(assertion.prf, pin, backup.envelope as unknown as PasskeyBackupEnvelope);
    if (opened.walletAddress.toLowerCase() !== backup.wallet_address.toLowerCase()) throw new Error('passkey_backup_wallet_mismatch');
    const publicKey = typeof backup.public_key_spki === 'string' && typeof backup.public_key_alg === 'number'
        ? { spki: backup.public_key_spki, algorithm: backup.public_key_alg }
        : null;
    return { ...opened, publicKey };
}

/** Provian could not be reached, so whether this passkey already backs up a wallet is unknown. */
export class PasskeyBackupOfflineError extends Error {
    constructor() { super('passkey_backup_offline'); this.name = 'PasskeyBackupOfflineError'; }
}

/** The screen that asked was left, or asked again, before the answer came: nothing was written. */
export class PasskeyAttemptAbandonedError extends Error {
    constructor() { super('passkey_attempt_abandoned'); this.name = 'PasskeyAttemptAbandonedError'; }
}

/**
 * What a Provian passkey the person already had turned out to be:
 *  - `wallet`: it backs up a wallet; that wallet is the one to open here (never a second one);
 *  - `vault`: it backs up no wallet; this browser's vault uses it and the screen goes on as before.
 */
export type ExistingPasskeyResult =
    | { kind: 'wallet'; mnemonic: string; walletAddress: string }
    | { kind: 'vault' };

/**
 * Make this browser's vault with a Provian passkey the person already has (on their phone, in
 * Apple Passwords, in a password app), instead of making another. One passkey prompt, inside the
 * click: any Provian passkey on this site may answer, and it must give its PRF secret.
 *
 * Using it never makes a second wallet. When the relay holds a passkey backup made with it, that
 * backup is opened with the PIN (the PIN it was made with) and its wallet is what this browser opens:
 * the caller restores it. Only when the relay says no backup was made with this passkey does the
 * vault start empty for the screen to go on. Whether a backup exists needs the relay, so without a
 * challenge, or when the relay cannot be reached, nothing is written (unknown = block).
 *
 * `isCurrent` is asked just before the vault is written: an answer that arrives after the person left
 * the screen, or asked again, writes nothing.
 */
export async function vaultFromExistingPasskey(
    pin: string,
    challenge: string | null,
    relay: Pick<PasskeyRestoreRelay, 'fetchPasskeyBackup'>,
    isCurrent: () => boolean = () => true,
): Promise<ExistingPasskeyResult> {
    if (!pinIsAcceptable(pin)) throw new Error('pin_invalid');
    if (!challenge) throw new PasskeyBackupOfflineError();
    const assertion = await getPasskey({ challenge: fromB64Url(challenge) });
    if (!assertion.prf) throw new PasskeyNoPrfError();
    if (!isCurrent()) throw new PasskeyAttemptAbandonedError();
    let opened: Awaited<ReturnType<typeof fetchAndOpenPasskeyBackup>> | null = null;
    try {
        opened = await fetchAndOpenPasskeyBackup(relay, assertion, pin);
    } catch (err) {
        const code = err instanceof Error ? err.message : '';
        if (code !== 'no_passkey_backup') {
            if (err instanceof PasskeyBackupWrongPinError) throw err;
            if (code.startsWith('passkey_restore_failed_') || ['relay_timeout', 'temporarily_unavailable', 'rate_limited'].includes(code) || err instanceof TypeError) {
                throw new PasskeyBackupOfflineError();
            }
            throw err;
        }
    }
    if (!isCurrent()) throw new PasskeyAttemptAbandonedError();
    await createVaultFromPasskey(pin, assertion, opened?.publicKey ?? null);
    return opened ? { kind: 'wallet', mnemonic: opened.mnemonic, walletAddress: opened.walletAddress } : { kind: 'vault' };
}
