/**
 * What the browser and the authenticator say about a passkey, read before it matters: whether the
 * browser can give a passkey its PRF secret (asked before any passkey is made), whether a passkey
 * is synced beyond this device (the signed flags byte), and telling the provider to drop a passkey
 * that turned out unusable.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticatorFlags, FORGET_PASSKEY_WAIT_MS, forgetUnusablePasskey, passkeyIsSynced, prfSecretBytes, prfSupport } from '../passkey';

const withData = (flags: number): Uint8Array => { const d = new Uint8Array(37); d[32] = flags; return d; };

function browser(statics: Record<string, unknown>): void {
    const PublicKeyCredential = Object.assign(function PublicKeyCredential() { /* constructor shape */ }, statics);
    vi.stubGlobal('window', { PublicKeyCredential, location: { hostname: 'app.provian.ai' } });
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('PRF support, asked before a passkey is made', () => {
    it('RED: a browser that says it has no PRF is "no", so no passkey is offered', async () => {
        browser({ getClientCapabilities: async () => ({ 'extension:prf': false, conditionalGet: true }) });
        await expect(prfSupport()).resolves.toBe('no');
    });

    it('"yes" when the browser says so; "unknown" when it does not say or cannot be asked', async () => {
        browser({ getClientCapabilities: async () => ({ 'extension:prf': true }) });
        await expect(prfSupport()).resolves.toBe('yes');
        browser({ getClientCapabilities: async () => ({}) });
        await expect(prfSupport()).resolves.toBe('unknown');
        browser({ getClientCapabilities: async () => { throw new Error('nope'); } });
        await expect(prfSupport()).resolves.toBe('unknown');
        browser({});
        await expect(prfSupport()).resolves.toBe('unknown');
    });
});

describe('a passkey synced beyond this device', () => {
    it('needs both backup-eligible and backed-up (RED: device-bound, or eligible only, is not)', () => {
        expect(passkeyIsSynced(withData(0x05 | 0x08 | 0x10))).toBe(true);
        expect(passkeyIsSynced(withData(0x05))).toBe(false);
        expect(passkeyIsSynced(withData(0x05 | 0x08))).toBe(false);
        expect(passkeyIsSynced(new Uint8Array(36))).toBe(false);
        expect(authenticatorFlags(withData(0x1d))).toEqual({ userPresent: true, userVerified: true, backupEligible: true, backedUp: true });
    });
});

describe('an unusable passkey', () => {
    it('is reported to its provider where the browser can, and never throws', async () => {
        const signal = vi.fn(async () => undefined);
        browser({ signalUnknownCredential: signal });
        await expect(forgetUnusablePasskey(new Uint8Array([1, 2, 3]))).resolves.toBe(true);
        expect(signal).toHaveBeenCalledWith({ rpId: 'app.provian.ai', credentialId: 'AQID' });
        browser({ signalUnknownCredential: async () => { throw new Error('refused'); } });
        await expect(forgetUnusablePasskey(new Uint8Array([1]))).resolves.toBe(false);
        browser({});
        await expect(forgetUnusablePasskey(new Uint8Array([1]))).resolves.toBe(false);
    });

    it('RED: a provider that never answers does not keep the screen waiting', async () => {
        vi.useFakeTimers();
        try {
            browser({ signalUnknownCredential: () => new Promise(() => undefined) });
            const outcome = forgetUnusablePasskey(new Uint8Array([1]));
            await vi.advanceTimersByTimeAsync(FORGET_PASSKEY_WAIT_MS);
            await expect(outcome).resolves.toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('the PRF secret, in the forms a passkey provider hands it back', () => {
    const secret = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    it('RED: an ArrayBuffer from another realm (a password-manager extension) is read, not taken as missing', async () => {
        const vm = await import('node:vm');
        const foreign = vm.runInNewContext('new Uint8Array(Array.from({ length: 32 }, (_, i) => i + 1)).buffer') as ArrayBuffer;
        expect(foreign instanceof ArrayBuffer).toBe(false);
        expect(prfSecretBytes(foreign)).toEqual(secret);
        const foreignView = vm.runInNewContext('new Uint8Array(Array.from({ length: 32 }, (_, i) => i + 1))') as Uint8Array;
        expect(prfSecretBytes(foreignView)).toEqual(secret);
    });

    it('reads the browser buffer, a typed array, a byte array and base64url text', () => {
        expect(prfSecretBytes(secret.slice().buffer)).toEqual(secret);
        expect(prfSecretBytes(new DataView(secret.slice().buffer))).toEqual(secret);
        expect(prfSecretBytes(Array.from(secret))).toEqual(secret);
        expect(prfSecretBytes(Buffer.from(secret).toString('base64url'))).toEqual(secret);
    });

    it('RED: too short, not bytes, or absent is no secret', () => {
        expect(prfSecretBytes(new Uint8Array(16))).toBeNull();
        expect(prfSecretBytes([1, 2, 300])).toBeNull();
        expect(prfSecretBytes({ first: 1 })).toBeNull();
        expect(prfSecretBytes(undefined)).toBeNull();
        expect(prfSecretBytes(null)).toBeNull();
    });

    // RED against the earlier parser, which skipped holes (filled later with zeros), truncated an
    // oversized result to its first 32 bytes, and threw on a view whose range did not fit its buffer.
    it('RED: an array with holes, a result longer than 32 bytes, or a view outside its buffer is no secret', () => {
        const sparse: number[] = Array.from(secret);
        delete sparse[5];
        expect(prfSecretBytes(sparse)).toBeNull();
        const holes = new Array<number>(32);
        holes[0] = 1;
        expect(prfSecretBytes(holes)).toBeNull();
        expect(prfSecretBytes(new Uint8Array(64).fill(1))).toBeNull();
        expect(prfSecretBytes(Array.from({ length: 33 }, () => 1))).toBeNull();
        const badView = { buffer: new ArrayBuffer(8), byteOffset: 4, byteLength: 32 };
        expect(prfSecretBytes(badView)).toBeNull();
    });
});
