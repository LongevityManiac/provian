/**
 * The Android app derives the Drive backup key natively (Hermes is too slow for pure-JS scrypt),
 * and that native result must equal the JS one bit for bit or a phone backup would not restore
 * in the web app. The native method is used only after it reproduces the RFC 7914 known answer.
 */
import { scryptSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const platform = { OS: 'android' as string };
let nativeModule: Record<string, unknown> | null = null;

vi.mock('react-native', () => ({
    get Platform() { return platform; },
    get NativeModules() { return nativeModule ? { ProvianCloudKeychainSync: nativeModule } : {}; },
}));

const hex = (b: Uint8Array | Buffer) => Buffer.from(b).toString('hex');

/** Native stand-in that derives correctly (Node's own scrypt, a separate implementation from noble). */
function honestNative() {
    const calls: number[] = [];
    const scrypt = async (pwHex: string, saltHex: string, n: number, r: number, p: number, dkLen: number) => {
        calls.push(n);
        return hex(scryptSync(Buffer.from(pwHex, 'hex'), Buffer.from(saltHex, 'hex'), dkLen, { N: n, r, p, maxmem: 512 * 1024 * 1024 }));
    };
    return { scrypt, calls };
}

async function load() {
    vi.resetModules();
    const mod = await import('./driveScrypt');
    const envelope = await import('./cloudBackupEnvelope');
    return { ...mod, nobleScrypt: envelope.nobleScrypt };
}

const PARAMS = { N: 65536, r: 8, p: 1, dkLen: 32 };
const pw = new TextEncoder().encode('drive backup 2026');
const salt = new Uint8Array(32).fill(0x0d);
const EXPECTED = 'c015b8ac7f75a38c1578ba9b883ce4d6b52beeb4ca4149829d4e0867f7f0f8a1';

describe('driveScrypt', () => {
    beforeEach(() => { platform.OS = 'android'; nativeModule = null; });

    it('the JS implementation reproduces the RFC 7914 known answer and the cross-checked backup key', async () => {
        const { passesScryptKnownAnswer, nobleScrypt } = await load();
        expect(await passesScryptKnownAnswer(nobleScrypt)).toBe(true);
        expect(hex(await nobleScrypt(pw, salt, PARAMS))).toBe(EXPECTED);
    });

    it('Android with a native method that passes the known answer: the native one derives the key', async () => {
        const native = honestNative();
        nativeModule = { scrypt: native.scrypt };
        const { driveScrypt, nobleScrypt } = await load();
        const impl = await driveScrypt();
        expect(impl).not.toBe(nobleScrypt);
        expect(hex(await impl(pw, salt, PARAMS))).toBe(EXPECTED);
        expect(native.calls).toEqual([1024, 65536]); // the known answer first, then the backup key
    });

    it('RED: a native method that gets the known answer wrong is never used', async () => {
        const wrong = vi.fn(async (_p: string, _s: string, _n: number, _r: number, _pp: number, dkLen: number) => '00'.repeat(dkLen));
        nativeModule = { scrypt: wrong };
        const { driveScrypt, nobleScrypt } = await load();
        const impl = await driveScrypt();
        expect(impl).toBe(nobleScrypt);
        expect(wrong).toHaveBeenCalledTimes(1);
        expect(hex(await impl(pw, salt, PARAMS))).toBe(EXPECTED);
    });

    it('a native error after the check (out of memory) falls back to JS for that call', async () => {
        const native = honestNative();
        let fail = false;
        nativeModule = { scrypt: async (...args: Parameters<typeof native.scrypt>) => { if (fail) throw new Error('SCRYPT_ERROR'); return native.scrypt(...args); } };
        const { driveScrypt } = await load();
        const impl = await driveScrypt();
        fail = true;
        expect(hex(await impl(pw, salt, PARAMS))).toBe(EXPECTED);
    });

    it('no native method (older build), or not Android (web, iPhone): JS', async () => {
        const a = await load();
        expect(await a.driveScrypt()).toBe(a.nobleScrypt);
        platform.OS = 'web';
        nativeModule = { scrypt: honestNative().scrypt };
        const b = await load();
        expect(await b.driveScrypt()).toBe(b.nobleScrypt);
    });
});
