/**
 * The browser vault and the passkey backup: the seed opens only with the passkey's PRF secret AND
 * the PIN, a backup made in one browser opens in another with the same passkey and PIN, and every
 * wrong ingredient is refused. Runs against Node's WebCrypto with a fake passkey.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PasskeyBackupEnvelope } from '../passkeyBackup';

class MemoryStorage {
    private map = new Map<string, string>();
    get length(): number { return this.map.size; }
    key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
    getItem(k: string): string | null { return this.map.has(k) ? this.map.get(k)! : null; }
    setItem(k: string, v: string): void { this.map.set(k, String(v)); }
    removeItem(k: string): void { this.map.delete(k); }
    clear(): void { this.map.clear(); }
}

/** Authenticator data whose flags byte is `flags` (0x18 = backup eligible + backed up). */
const authData = (flags: number): Uint8Array => { const d = new Uint8Array(37); d[32] = flags; return d; };
const SYNCED = 0x05 | 0x18;
const DEVICE_BOUND = 0x05;

const passkeyState = vi.hoisted(() => ({
    prf: new Uint8Array(32).fill(7) as Uint8Array | null,
    /** PRF at creation; null makes the vault ask the passkey again (get). */
    createPrf: undefined as Uint8Array | null | undefined,
    credentialId: new Uint8Array(16).fill(3),
    flags: 0x05 | 0x18,
    getCancels: 0,
    calls: [] as string[],
    forgotten: [] as Uint8Array[],
}));

vi.mock('../passkey', () => {
    class PasskeyCancelledError extends Error {}
    const synced = (d: Uint8Array) => d.length >= 37 && (d[32] & 0x08) !== 0 && (d[32] & 0x10) !== 0;
    const data = () => { const d = new Uint8Array(37); d[32] = passkeyState.flags; return d; };
    return {
        PRF_SALT: new Uint8Array(32),
        PasskeyUnavailableError: class extends Error {},
        PasskeyCancelledError,
        webAuthnAvailable: () => true,
        rpId: () => 'app.provian.ai',
        passkeyIsSynced: synced,
        forgetUnusablePasskey: async (id: Uint8Array) => { passkeyState.forgotten.push(id); return true; },
        createPasskey: async () => {
            passkeyState.calls.push('create');
            const prf = passkeyState.createPrf === undefined ? passkeyState.prf : passkeyState.createPrf;
            return { credentialId: passkeyState.credentialId, prf, publicKeySpki: new Uint8Array([1, 2, 3]), publicKeyAlgorithm: -7, synced: synced(data()) };
        },
        getPasskey: async () => {
            passkeyState.calls.push('get');
            if (passkeyState.getCancels > 0) { passkeyState.getCancels -= 1; throw new PasskeyCancelledError('cancelled'); }
            return { credentialId: passkeyState.credentialId, prf: passkeyState.prf, authenticatorData: data(), clientDataJSON: new Uint8Array(2), signature: new Uint8Array(70) };
        },
    };
});

vi.mock('../webKv', async (importOriginal) => {
    const real = await importOriginal<typeof import('../webKv')>();
    let deviceKey: CryptoKey | null = null;
    return {
        ...real,
        deviceAesKey: async () => (deviceKey ??= await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])),
    };
});

const vault = await import('../webVault');
const backup = await import('../passkeyBackup');

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const ADDRESS = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';

const persistCalls = { count: 0 };

beforeEach(() => {
    vi.stubGlobal('window', { localStorage: new MemoryStorage() });
    vi.stubGlobal('navigator', { storage: { persisted: async () => false, persist: async () => { persistCalls.count += 1; return true; } } });
    persistCalls.count = 0;
    passkeyState.prf = new Uint8Array(32).fill(7);
    passkeyState.createPrf = undefined;
    passkeyState.flags = SYNCED;
    passkeyState.getCancels = 0;
    passkeyState.calls = [];
    passkeyState.forgotten = [];
    vault.lockVault();
});

const proof = (flags = SYNCED) => ({ credentialId: passkeyState.credentialId, prf: passkeyState.prf, authenticatorData: authData(flags), clientDataJSON: new Uint8Array(2), signature: new Uint8Array(70) });

describe('browser vault', () => {
    it('stores the seed sealed and opens it again with the passkey and PIN', async () => {
        await vault.createVault('246813', 'Provian wallet');
        await vault.writeSeedItem('slot', MNEMONIC);
        const raw = window.localStorage.getItem('provian_seed:slot')!;
        expect(raw).not.toContain('abandon');
        vault.lockVault();
        await expect(vault.readSeedItem('slot')).rejects.toBeInstanceOf(vault.VaultClosedError);
        await vault.unlockVault('246813');
        expect(await vault.readSeedItem('slot')).toBe(MNEMONIC);
    });

    it('RED: a wrong PIN does not open it, and five in a row make the person wait', async () => {
        await vault.createVault('246813', 'Provian wallet');
        vault.lockVault();
        for (let i = 0; i < 4; i++) await expect(vault.unlockVault('000000')).rejects.toBeInstanceOf(vault.WrongPinError);
        await expect(vault.unlockVault('000000')).rejects.toBeInstanceOf(vault.VaultLockedOutError);
        await expect(vault.unlockVault('246813')).rejects.toBeInstanceOf(vault.VaultLockedOutError);
        expect(vault.isVaultOpen()).toBe(false);
    });

    it('RED: the right PIN with another passkey secret does not open it', async () => {
        await vault.createVault('246813', 'Provian wallet');
        vault.lockVault();
        passkeyState.prf = new Uint8Array(32).fill(8);
        await expect(vault.unlockVault('246813')).rejects.toBeInstanceOf(vault.WrongPinError);
    });

    it('RED: a passkey without PRF is refused, reported to its provider as unusable, and no vault is written', async () => {
        passkeyState.prf = null;
        await expect(vault.createVault('246813', 'Provian wallet')).rejects.toBeInstanceOf(vault.PasskeyNoPrfError);
        expect(vault.hasVault()).toBe(false);
        expect(vault.isVaultOpen()).toBe(false);
        expect(backup.canMakePasskeyBackup()).toBe(false);
        expect(passkeyState.forgotten).toEqual([passkeyState.credentialId]);
        expect(vault.hasUnfinishedPasskey()).toBe(false);
    });

    it('RED: a retry after the PRF prompt was cancelled asks the same passkey again instead of making another', async () => {
        passkeyState.createPrf = null;
        passkeyState.getCancels = 1;
        await expect(vault.createVault('246813', 'Provian wallet')).rejects.toThrow();
        expect(vault.hasVault()).toBe(false);
        expect(vault.hasUnfinishedPasskey()).toBe(true);
        await vault.createVault('246813', 'Provian wallet');
        expect(passkeyState.calls.filter(c => c === 'create')).toHaveLength(1);
        expect(passkeyState.calls).toEqual(['create', 'get', 'get']);
        expect(vault.hasVault()).toBe(true);
        expect(vault.hasUnfinishedPasskey()).toBe(false);
        expect(passkeyState.forgotten).toEqual([]);
    });

    it('asks the browser to keep its storage when the vault is made and opened', async () => {
        await vault.createVault('246813', 'Provian wallet');
        expect(persistCalls.count).toBe(1);
        vault.lockVault();
        await vault.unlockVault('246813');
        expect(persistCalls.count).toBe(2);
        vi.stubGlobal('navigator', {});
        await expect(vault.requestPersistentStorage()).resolves.toBe(false);
    });

    it('RED: a vault cannot be opened by a passkey answer that carries no PRF secret', async () => {
        await vault.createVault('246813', 'Provian wallet');
        vault.lockVault();
        passkeyState.prf = null;
        await expect(vault.unlockVault('246813')).rejects.toBeInstanceOf(vault.PasskeyNoPrfError);
        expect(vault.isVaultOpen()).toBe(false);
    });

    it('wipe removes the vault and every seed item', async () => {
        await vault.createVault('246813', 'Provian wallet');
        await vault.writeSeedItem('slot', MNEMONIC);
        vault.wipeVault();
        expect(vault.hasVault()).toBe(false);
        expect(vault.hasSeedItem('slot')).toBe(false);
        expect(vault.isVaultOpen()).toBe(false);
    });
});

describe('passkey backup', () => {
    it('a backup made in one browser opens in another with the same passkey and PIN', async () => {
        await vault.createVault('246813', 'Provian wallet');
        let stored: Record<string, unknown> | null = null;
        await backup.makePasskeyBackup({ storePasskeyBackup: async (body) => { stored = body; } }, MNEMONIC, ADDRESS, proof());
        expect(stored).not.toBeNull();
        const body = stored as unknown as { envelope: PasskeyBackupEnvelope; wallet_address: string; rp_id: string };
        expect(JSON.stringify(body)).not.toContain('abandon');
        expect(body.wallet_address).toBe(ADDRESS.toLowerCase());
        expect(body.rp_id).toBe('app.provian.ai');
        // The envelope shape the relay validates.
        expect(body.envelope.iv).toHaveLength(16);
        expect(body.envelope.pin_salt.length).toBeGreaterThanOrEqual(24);
        // The passkey's own answer goes with it, for the relay to check the signed sync flags.
        expect((stored as unknown as { assertion: { authenticator_data: string } }).assertion.authenticator_data).toBeTruthy();

        // A different browser: nothing local, the same passkey.
        vi.stubGlobal('window', { localStorage: new MemoryStorage() });
        vault.lockVault();
        passkeyState.calls = [];
        const relay = {
            passkeyBackupChallenge: async () => 'challenge',
            fetchPasskeyBackup: async () => ({ wallet_address: body.wallet_address, envelope: body.envelope as unknown as Record<string, unknown> }),
        };
        const assertion = proof();
        const opened = await backup.fetchAndOpenPasskeyBackup(relay, assertion, '246813');
        expect(opened).toEqual({ mnemonic: MNEMONIC, walletAddress: ADDRESS.toLowerCase(), publicKey: null });
        // Without the passkey's public key this browser could not refresh the backup; with it, it can.
        await vault.createVaultFromPasskey('246813', assertion);
        expect(backup.canMakePasskeyBackup()).toBe(false);
        vault.wipeVault();
        await vault.createVaultFromPasskey('246813', assertion, { spki: 'AQID', algorithm: -7 });
        expect(backup.canMakePasskeyBackup()).toBe(true);
        expect(vault.isVaultOpen()).toBe(true);
        vault.lockVault();
        await vault.unlockVault('246813');
        expect(passkeyState.calls).not.toContain('create');
    });

    it('RED: the wrong PIN or another passkey cannot open a backup', async () => {
        const envelope = await backup.sealPasskeyBackup(new Uint8Array(32).fill(7), '246813', MNEMONIC, ADDRESS);
        await expect(backup.openPasskeyBackup(new Uint8Array(32).fill(7), '246814', envelope)).rejects.toBeInstanceOf(backup.PasskeyBackupWrongPinError);
        await expect(backup.openPasskeyBackup(new Uint8Array(32).fill(9), '246813', envelope)).rejects.toBeInstanceOf(backup.PasskeyBackupWrongPinError);
        await expect(backup.openPasskeyBackup(new Uint8Array(32).fill(7), '246813', envelope)).resolves.toMatchObject({ mnemonic: MNEMONIC });
    });

    it('RED: a backup the relay names for another wallet is refused', async () => {
        const envelope = await backup.sealPasskeyBackup(new Uint8Array(32).fill(7), '246813', MNEMONIC, ADDRESS);
        const relay = {
            passkeyBackupChallenge: async () => 'c',
            fetchPasskeyBackup: async () => ({ wallet_address: '0x' + '1'.repeat(40), envelope: envelope as unknown as Record<string, unknown> }),
        };
        const assertion = { credentialId: new Uint8Array(16), prf: new Uint8Array(32).fill(7), authenticatorData: new Uint8Array(37), clientDataJSON: new Uint8Array(2), signature: new Uint8Array(70) };
        await expect(backup.fetchAndOpenPasskeyBackup(relay, assertion, '246813')).rejects.toThrow('passkey_backup_wallet_mismatch');
    });
});

describe('a passkey backup needs a synced passkey', () => {
    it('RED: a passkey kept on this device only is refused before anything is sent', async () => {
        passkeyState.flags = DEVICE_BOUND;
        await vault.createVault('246813', 'Provian wallet');
        // Known at creation: no passkey backup is offered, and the screen can say why.
        expect(backup.canMakePasskeyBackup()).toBe(false);
        expect(backup.passkeyBackupRefusedAsDeviceBound()).toBe(true);
        const store = vi.fn(async () => undefined);
        await expect(backup.makePasskeyBackup({ storePasskeyBackup: store }, MNEMONIC, ADDRESS, proof(DEVICE_BOUND))).rejects.toBeInstanceOf(backup.PasskeyNotSyncedError);
        await expect(backup.assertForBackup('Y2hhbGxlbmdl')).rejects.toBeInstanceOf(backup.PasskeyNotSyncedError);
        // Eligible but not backed up now is not synced either.
        await expect(backup.makePasskeyBackup({ storePasskeyBackup: store }, MNEMONIC, ADDRESS, proof(0x05 | 0x08))).rejects.toBeInstanceOf(backup.PasskeyNotSyncedError);
        expect(store).not.toHaveBeenCalled();
    });

    it('a synced passkey makes the backup, and its answer says so for the vault too', async () => {
        await vault.createVault('246813', 'Provian wallet');
        expect(backup.canMakePasskeyBackup()).toBe(true);
        const assertion = await backup.assertForBackup('Y2hhbGxlbmdl');
        const store = vi.fn(async () => undefined);
        await backup.makePasskeyBackup({ storePasskeyBackup: store }, MNEMONIC, ADDRESS, assertion);
        expect(store).toHaveBeenCalledTimes(1);
        // Another passkey's answer is not this vault's proof.
        await expect(backup.makePasskeyBackup({ storePasskeyBackup: store }, MNEMONIC, ADDRESS, { ...assertion, credentialId: new Uint8Array(16).fill(9) }))
            .rejects.toThrow('passkey_backup_wrong_passkey');
    });
});

describe('the PIN for showing the recovery phrase', () => {
    it('is bound to the reveal action, so another action queued first cannot use it up (RED)', async () => {
        const unlock = await import('../unlockRequests');
        unlock.requirePinForAction('Show recovery phrase');
        expect(unlock.takePinForAction('Sign a transaction')).toBeNull();
        expect(unlock.takePinForAction('Show recovery phrase')).toBe('reveal');
        expect(unlock.takePinForAction('Show recovery phrase')).toBeNull();
    });

    it('names what it is for: moving the wallet by QR code asks under its own title', async () => {
        const unlock = await import('../unlockRequests');
        unlock.requirePinForAction('Move to iPhone', 'move');
        unlock.requirePinForAction('Move to iPhone');
        expect(unlock.takePinForAction('Move to iPhone')).toBe('move');
        expect(unlock.takePinForAction('Move to iPhone')).toBe('reveal');
        expect(unlock.takePinForAction('Move to iPhone')).toBeNull();
    });
});
