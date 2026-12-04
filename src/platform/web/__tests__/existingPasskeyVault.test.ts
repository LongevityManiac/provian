/**
 * A new browser's vault made with the Provian passkey the person already has, instead of a new one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({
    getPasskey: vi.fn(),
    createPasskey: vi.fn(),
    createVaultFromPasskey: vi.fn(async () => undefined),
}));
vi.mock('../passkey', async (orig) => ({ ...(await orig<typeof import('../passkey')>()), getPasskey: fx.getPasskey, createPasskey: fx.createPasskey }));
vi.mock('../webVault', async (orig) => ({ ...(await orig<typeof import('../webVault')>()), createVaultFromPasskey: fx.createVaultFromPasskey }));

import { vaultFromExistingPasskey } from '../passkeyBackup';
import { PasskeyNoPrfError } from '../webVault';
import { toB64Url } from '../webKv';

const assertion = (prf: Uint8Array | null) => ({
    credentialId: new Uint8Array([1, 2, 3]),
    prf,
    authenticatorData: new Uint8Array([4]),
    clientDataJSON: new Uint8Array([5]),
    signature: new Uint8Array([6]),
});
const PRF = new Uint8Array(32).fill(7);

beforeEach(() => { fx.getPasskey.mockReset(); fx.createPasskey.mockReset(); fx.createVaultFromPasskey.mockClear(); });

describe('making the vault with an existing Provian passkey', () => {
    it('RED: asks any Provian passkey (no new one), over the relay challenge, and keeps its public key', async () => {
        fx.getPasskey.mockResolvedValue(assertion(PRF));
        const fetchPasskeyBackup = vi.fn(async () => ({ wallet_address: '0xabc', envelope: {}, public_key_spki: 'SPKI', public_key_alg: -7 }));
        await vaultFromExistingPasskey('123456', toB64Url(new Uint8Array([9, 9])), { fetchPasskeyBackup });
        expect(fx.createPasskey).not.toHaveBeenCalled();
        const asked = fx.getPasskey.mock.calls[0][0] as { allow?: unknown; challenge: Uint8Array };
        expect(asked.allow).toBeUndefined();
        expect([...asked.challenge]).toEqual([9, 9]);
        expect(fetchPasskeyBackup).toHaveBeenCalledWith(expect.objectContaining({ credential_id: toB64Url(new Uint8Array([1, 2, 3])) }));
        expect(fx.createVaultFromPasskey).toHaveBeenCalledWith('123456', assertion(PRF), { spki: 'SPKI', algorithm: -7 });
    });

    it('a passkey with no backup on the relay still makes the vault (without a public key)', async () => {
        fx.getPasskey.mockResolvedValue(assertion(PRF));
        await vaultFromExistingPasskey('123456', toB64Url(new Uint8Array([1])), { fetchPasskeyBackup: async () => { throw new Error('no_passkey_backup'); } });
        expect(fx.createVaultFromPasskey).toHaveBeenCalledWith('123456', assertion(PRF), null);
    });

    it('offline (no challenge) asks the passkey anyway and never calls the relay', async () => {
        fx.getPasskey.mockResolvedValue(assertion(PRF));
        const fetchPasskeyBackup = vi.fn();
        await vaultFromExistingPasskey('123456', null, { fetchPasskeyBackup });
        expect(fx.getPasskey).toHaveBeenCalledWith({});
        expect(fetchPasskeyBackup).not.toHaveBeenCalled();
        expect(fx.createVaultFromPasskey).toHaveBeenCalledWith('123456', assertion(PRF), null);
    });

    it('a passkey that gives no PRF secret makes no vault', async () => {
        fx.getPasskey.mockResolvedValue(assertion(null));
        await expect(vaultFromExistingPasskey('123456', null, { fetchPasskeyBackup: vi.fn() })).rejects.toBeInstanceOf(PasskeyNoPrfError);
        expect(fx.createVaultFromPasskey).not.toHaveBeenCalled();
    });

    it('a PIN that breaks the rule asks for no passkey', async () => {
        await expect(vaultFromExistingPasskey('1', null, { fetchPasskeyBackup: vi.fn() })).rejects.toThrow('pin_invalid');
        expect(fx.getPasskey).not.toHaveBeenCalled();
    });
});

describe('the vault setup screen', () => {
    it('RED: offers the existing passkey beside making a new one', async () => {
        const { readFileSync } = await import('fs');
        const { resolve } = await import('path');
        const screen = readFileSync(resolve(__dirname, '../../withWebVault.web.tsx'), 'utf8');
        expect(screen).toMatch(/testID="web-vault-use-existing"/);
        expect(screen).toMatch(/await vaultFromExistingPasskey\(pin, current, relay\)/);
    });
});
