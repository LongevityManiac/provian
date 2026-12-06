/**
 * "Use the Provian passkey I already have": a new browser's vault made with a passkey the person
 * already has. Using it never makes a second wallet: when the passkey backs up a wallet, that wallet
 * is what this browser opens; only a passkey that backs up no wallet lets the screen go on.
 *
 * Runs the real vault (webVault) and the real passkey-backup sealing over Node's WebCrypto; only the
 * browser's passkey prompt and the relay are faked. So the test tells wallet A (the one the passkey's
 * backup holds) from a fresh empty vault for a new wallet B.
 *
 * RED control, recorded by hand 2026-12-05 against `git show HEAD:src/platform/web/passkeyBackup.ts`:
 * "a passkey that backs up a wallet opens that wallet" fails (HEAD returns nothing and the create flow
 * goes on to make wallet B), "offline … writes nothing" fails (HEAD made a vault without asking the
 * relay), and "an answer after the screen was left writes nothing" fails (HEAD writes the vault).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

class MemoryStorage {
    private map = new Map<string, string>();
    get length(): number { return this.map.size; }
    key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
    getItem(k: string): string | null { return this.map.has(k) ? this.map.get(k)! : null; }
    setItem(k: string, v: string): void { this.map.set(k, String(v)); }
    removeItem(k: string): void { this.map.delete(k); }
    clear(): void { this.map.clear(); }
}

const fx = vi.hoisted(() => ({
    prf: new Uint8Array(32).fill(7) as Uint8Array | null,
    asked: [] as Array<{ challenge?: Uint8Array; allow?: unknown }>,
    created: 0,
}));

vi.mock('../passkey', async (orig) => {
    const real = await orig<typeof import('../passkey')>();
    return {
        ...real,
        rpId: () => 'app.provian.ai',
        createPasskey: async () => { fx.created += 1; throw new Error('a new passkey must not be made'); },
        getPasskey: async (options: { challenge?: Uint8Array; allow?: unknown }) => {
            fx.asked.push(options);
            const data = new Uint8Array(37); data[32] = 0x05 | 0x18;
            return { credentialId: new Uint8Array([1, 2, 3]), prf: fx.prf, authenticatorData: data, clientDataJSON: new Uint8Array(2), signature: new Uint8Array(70) };
        },
    };
});
vi.mock('../webKv', async (orig) => {
    const real = await orig<typeof import('../webKv')>();
    let deviceKey: CryptoKey | null = null;
    return { ...real, deviceAesKey: async () => (deviceKey ??= await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])) };
});

const vault = await import('../webVault');
const backup = await import('../passkeyBackup');
const { toB64Url } = await import('../webKv');

const PIN = '246813';
const WALLET_A = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
const MNEMONIC_A = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const CHALLENGE = toB64Url(new Uint8Array([9, 9]));

/** The relay's answer for this passkey: wallet A's sealed backup, or "none". */
async function relayHolding(walletA: boolean) {
    const envelope = await backup.sealPasskeyBackup(new Uint8Array(32).fill(7), PIN, MNEMONIC_A, WALLET_A);
    return vi.fn(async () => {
        if (!walletA) throw new Error('no_passkey_backup');
        return { wallet_address: WALLET_A.toLowerCase(), envelope: envelope as unknown as Record<string, unknown>, public_key_spki: 'SPKI', public_key_alg: -7 };
    });
}

beforeEach(() => {
    vi.stubGlobal('window', { localStorage: new MemoryStorage() });
    vi.stubGlobal('navigator', { storage: { persisted: async () => false, persist: async () => true } });
    fx.prf = new Uint8Array(32).fill(7);
    fx.asked = [];
    fx.created = 0;
    vault.lockVault();
});

describe('making the vault with an existing Provian passkey', () => {
    it('a passkey that backs up a wallet opens that wallet: the same seed, never a new one', async () => {
        const fetchPasskeyBackup = await relayHolding(true);
        const result = await backup.vaultFromExistingPasskey(PIN, CHALLENGE, { fetchPasskeyBackup });
        expect(result.kind).toBe('wallet');
        expect(result.kind === 'wallet' && result.mnemonic).toBe(MNEMONIC_A);
        expect(result.kind === 'wallet' && result.walletAddress.toLowerCase()).toBe(WALLET_A.toLowerCase());
        expect(fx.created).toBe(0);
        // Any Provian passkey may answer, over the relay challenge.
        expect(fx.asked[0].allow).toBeUndefined();
        expect([...(fx.asked[0].challenge ?? [])]).toEqual([9, 9]);
        // The vault is made with that passkey and the relay's copy of its public key, so this browser
        // can refresh wallet A's backup later.
        expect(vault.hasVault()).toBe(true);
        expect(vault.openVaultSecrets()?.publicKeySpki).toBe('SPKI');
    });

    it('a passkey that backs up no wallet makes the vault and lets the screen go on', async () => {
        const result = await backup.vaultFromExistingPasskey(PIN, CHALLENGE, { fetchPasskeyBackup: await relayHolding(false) });
        expect(result).toEqual({ kind: 'vault' });
        expect(vault.hasVault()).toBe(true);
    });

    it('a PIN that does not open the passkey\'s backup writes nothing', async () => {
        await expect(backup.vaultFromExistingPasskey('999999', CHALLENGE, { fetchPasskeyBackup: await relayHolding(true) }))
            .rejects.toBeInstanceOf(backup.PasskeyBackupWrongPinError);
        expect(vault.hasVault()).toBe(false);
    });

    it('offline (no challenge, or the relay cannot be reached) writes nothing: whether a wallet exists is unknown', async () => {
        const fetchPasskeyBackup = vi.fn();
        await expect(backup.vaultFromExistingPasskey(PIN, null, { fetchPasskeyBackup })).rejects.toBeInstanceOf(backup.PasskeyBackupOfflineError);
        expect(fetchPasskeyBackup).not.toHaveBeenCalled();
        await expect(backup.vaultFromExistingPasskey(PIN, CHALLENGE, { fetchPasskeyBackup: async () => { throw new Error('relay_timeout'); } }))
            .rejects.toBeInstanceOf(backup.PasskeyBackupOfflineError);
        await expect(backup.vaultFromExistingPasskey(PIN, CHALLENGE, { fetchPasskeyBackup: async () => { throw new Error('passkey_restore_failed_503'); } }))
            .rejects.toBeInstanceOf(backup.PasskeyBackupOfflineError);
        expect(vault.hasVault()).toBe(false);
    });

    it('an answer after the screen was left (or asked again) writes nothing', async () => {
        let current = true;
        const fetchPasskeyBackup = vi.fn(async () => { current = false; throw new Error('no_passkey_backup'); });
        await expect(backup.vaultFromExistingPasskey(PIN, CHALLENGE, { fetchPasskeyBackup }, () => current))
            .rejects.toBeInstanceOf(backup.PasskeyAttemptAbandonedError);
        expect(vault.hasVault()).toBe(false);
    });

    it('a passkey that gives no PRF secret makes no vault', async () => {
        fx.prf = null;
        await expect(backup.vaultFromExistingPasskey(PIN, CHALLENGE, { fetchPasskeyBackup: vi.fn() })).rejects.toBeInstanceOf(vault.PasskeyNoPrfError);
        expect(vault.hasVault()).toBe(false);
    });

    it('a PIN that breaks the rule asks for no passkey', async () => {
        await expect(backup.vaultFromExistingPasskey('1', CHALLENGE, { fetchPasskeyBackup: vi.fn() })).rejects.toThrow('pin_invalid');
        expect(fx.asked).toHaveLength(0);
    });

    it('an unreadable vault record is never written over', async () => {
        window.localStorage.setItem('provian_web_vault_v1', '{"v":99}');
        expect(vault.vaultPresence()).toBe('unreadable');
        await expect(backup.vaultFromExistingPasskey(PIN, CHALLENGE, { fetchPasskeyBackup: await relayHolding(false) }))
            .rejects.toBeInstanceOf(vault.VaultUnreadableError);
        expect(window.localStorage.getItem('provian_web_vault_v1')).toBe('{"v":99}');
    });
});
