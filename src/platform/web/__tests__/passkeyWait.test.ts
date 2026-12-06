/**
 * A passkey request the browser never answers: the screen can see it waiting and cancel it, the
 * cancel always ends the request (even though the browser stays silent), and the next creation asks
 * in the plainest form.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A fresh module per test: what an earlier test cancelled never shapes the next one's request.
let passkey: typeof import('../passkey');
beforeEach(async () => { vi.resetModules(); passkey = await import('../passkey'); });

type CreateOptions = { publicKey: { pubKeyCredParams: Array<{ alg: number }>; extensions?: unknown }; signal?: AbortSignal };

/** A browser whose passkey calls never settle on their own, recording what it was asked. */
function silentBrowser(): { creates: CreateOptions[]; gets: unknown[] } {
    const asked = { creates: [] as CreateOptions[], gets: [] as unknown[] };
    const PublicKeyCredential = function PublicKeyCredential() { /* constructor shape */ };
    vi.stubGlobal('window', { PublicKeyCredential, location: { hostname: 'app.provian.ai' } });
    vi.stubGlobal('PublicKeyCredential', PublicKeyCredential);
    vi.stubGlobal('navigator', {
        credentials: {
            create: (options: CreateOptions) => { asked.creates.push(options); return new Promise(() => undefined); },
            get: (options: unknown) => { asked.gets.push(options); return new Promise(() => undefined); },
        },
    });
    return asked;
}

afterEach(() => { passkey.cancelPasskeyRequest(); vi.unstubAllGlobals(); });

describe('a passkey request the browser never answers', () => {
    it('RED: is visible as waiting, and Cancel ends it as cancelled although the browser stays silent', async () => {
        silentBrowser();
        const changes = vi.fn();
        const stop = passkey.onPasskeyRequestChange(changes);
        expect(passkey.passkeyRequestStartedAt()).toBeNull();
        const attempt = passkey.createPasskey('Provian wallet');
        expect(passkey.passkeyRequestStartedAt()).not.toBeNull();
        passkey.cancelPasskeyRequest();
        await expect(attempt).rejects.toBeInstanceOf(passkey.PasskeyCancelledError);
        expect(passkey.passkeyRequestStartedAt()).toBeNull();
        expect(changes).toHaveBeenCalledTimes(2);
        stop();
    });

    it('a sign-in request that never answers is cancelled the same way', async () => {
        silentBrowser();
        const attempt = passkey.getPasskey();
        expect(passkey.passkeyRequestStartedAt()).not.toBeNull();
        passkey.cancelPasskeyRequest();
        await expect(attempt).rejects.toBeInstanceOf(passkey.PasskeyCancelledError);
    });

    it('RED: after an unanswered creation is cancelled, the next one asks in the plain form: one algorithm, PRF switched on but not evaluated', async () => {
        const asked = silentBrowser();
        const first = passkey.createPasskey('Provian wallet');
        passkey.cancelPasskeyRequest();
        await expect(first).rejects.toBeInstanceOf(passkey.PasskeyCancelledError);
        const second = passkey.createPasskey('Provian wallet');
        passkey.cancelPasskeyRequest();
        await expect(second).rejects.toBeInstanceOf(passkey.PasskeyCancelledError);
        const third = passkey.createPasskey('Provian wallet');
        expect(asked.creates[0].publicKey.extensions).toBeDefined();
        expect(asked.creates[0].publicKey.pubKeyCredParams.map(p => p.alg)).toEqual([-7, -257]);
        // The plain form still switches PRF on: a security key can give a PRF secret later only if it
        // was asked to enable one when the passkey was made.
        expect(asked.creates[1].publicKey.extensions).toEqual({ prf: {} });
        expect(asked.creates[1].publicKey.pubKeyCredParams.map(p => p.alg)).toEqual([-7]);
        // Cancelling the plain one keeps the plain form; every request carries the cancel signal.
        expect(asked.creates[2].publicKey.extensions).toEqual({ prf: {} });
        expect(asked.creates.every(c => c.signal instanceof AbortSignal)).toBe(true);
        passkey.cancelPasskeyRequest();
        await expect(third).rejects.toBeInstanceOf(passkey.PasskeyCancelledError);
    });
});
