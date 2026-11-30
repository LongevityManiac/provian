/**
 * Which scrypt derives a Google Drive backup key on this device.
 *
 * The web app (a browser JIT) runs @noble/hashes' scrypt in well under a second. Under Hermes on
 * Android the same pure-JS derivation takes tens of seconds, so the Android app uses the native
 * one in its cloud-backup module (ProvianScrypt.java). Both must produce the same bytes — a backup
 * made on the phone restores in the web app and the other way round — so the native one is used
 * only after it reproduces an RFC 7914 known answer in this process. A native build without the
 * method, a failed known answer, or a native error (out of memory included) falls back to the
 * JS implementation: slower, never wrong.
 */

import { NativeModules, Platform } from 'react-native';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { nobleScrypt, type ScryptImplementation } from './cloudBackupEnvelope';

type NativeScrypt = (passwordHex: string, saltHex: string, n: number, r: number, p: number, dkLen: number) => Promise<string>;

/** RFC 7914 section 12, second vector: scrypt("password", "NaCl", N=1024, r=8, p=16, dkLen=64). */
export const SCRYPT_KNOWN_ANSWER = {
    password: 'password',
    salt: 'NaCl',
    N: 1024,
    r: 8,
    p: 16,
    dkLen: 64,
    expectedHex: 'fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b373162'
        + '2eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640',
} as const;

function nativeScryptMethod(): NativeScrypt | null {
    if (Platform.OS !== 'android') return null;
    const mod = NativeModules.ProvianCloudKeychainSync as { scrypt?: unknown } | null | undefined;
    return mod && typeof mod.scrypt === 'function' ? (mod.scrypt as NativeScrypt) : null;
}

function fromNative(method: NativeScrypt): ScryptImplementation {
    return async (password, salt, params) => {
        const hex = await method(bytesToHex(password), bytesToHex(salt), params.N, params.r, params.p, params.dkLen);
        if (typeof hex !== 'string' || hex.length !== params.dkLen * 2) throw new Error('native_scrypt_bad_output');
        return hexToBytes(hex);
    };
}

/** Wraps an implementation so any failure of it falls back to the JS one for that call. */
function withFallback(primary: ScryptImplementation): ScryptImplementation {
    return async (password, salt, params) => {
        try {
            return await primary(password, salt, params);
        } catch {
            return nobleScrypt(password, salt, params);
        }
    };
}

/** Whether `impl` reproduces the RFC 7914 known answer. */
export async function passesScryptKnownAnswer(impl: ScryptImplementation): Promise<boolean> {
    const enc = new TextEncoder();
    try {
        const out = await impl(enc.encode(SCRYPT_KNOWN_ANSWER.password), enc.encode(SCRYPT_KNOWN_ANSWER.salt), SCRYPT_KNOWN_ANSWER);
        return bytesToHex(out) === SCRYPT_KNOWN_ANSWER.expectedHex;
    } catch {
        return false;
    }
}

let selected: Promise<ScryptImplementation> | null = null;

/** The scrypt this device uses for a Drive backup (checked once per process). */
export function driveScrypt(): Promise<ScryptImplementation> {
    if (!selected) {
        selected = (async () => {
            const method = nativeScryptMethod();
            if (!method) return nobleScrypt;
            const native = fromNative(method);
            return (await passesScryptKnownAnswer(native)) ? withFallback(native) : nobleScrypt;
        })();
    }
    return selected;
}

/** Tests only: forget the checked choice. */
export function resetDriveScryptForTests(): void {
    selected = null;
}
