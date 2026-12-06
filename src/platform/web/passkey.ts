/**
 * Passkeys (WebAuthn) for the web app: Touch ID / Face ID / Windows Hello / a security key.
 *
 * One passkey per wallet on this origin. Its PRF extension gives 32 secret bytes that only the
 * authenticator can produce, the same on every device the passkey syncs to (iCloud Keychain,
 * Google Password Manager). Those bytes plus the person's PIN derive the keys that encrypt the
 * seed: in this browser (webVault) and in the passkey backup Provian stores (passkeyBackup).
 * Every call asks for user verification, so each use is a fingerprint, face or device PIN.
 */
import { sha256 } from '@noble/hashes/sha256';
import { bufferOf, fromB64Url, toB64Url, utf8 } from './webKv';

/** The PRF input. Constant, so a synced passkey yields the same secret on any computer. */
export const PRF_SALT: Uint8Array = sha256(utf8('provian-passkey-prf-v1'));

export class PasskeyUnavailableError extends Error {
    constructor() { super('passkey_unavailable'); this.name = 'PasskeyUnavailableError'; }
}
export class PasskeyCancelledError extends Error {
    constructor() { super('passkey_cancelled'); this.name = 'PasskeyCancelledError'; }
}

export function webAuthnAvailable(): boolean {
    return typeof window !== 'undefined'
        && typeof window.PublicKeyCredential === 'function'
        && !!navigator.credentials?.create;
}

type ClientCapabilities = Record<string, boolean | undefined>;
type PublicKeyCredentialStatics = {
    getClientCapabilities?: () => Promise<ClientCapabilities>;
    signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>;
};

function credentialStatics(): PublicKeyCredentialStatics | null {
    if (typeof window === 'undefined' || typeof window.PublicKeyCredential !== 'function') return null;
    return window.PublicKeyCredential as unknown as PublicKeyCredentialStatics;
}

/**
 * Whether this browser can give a passkey its PRF secret, asked before any passkey is made:
 * 'no' when the browser says it cannot (a wallet cannot be protected here), 'yes' when it says it
 * can, 'unknown' when the browser does not say (older browsers; the passkey itself then decides).
 * A 'yes' is about the browser only: an authenticator without PRF is still refused after it answers.
 */
export async function prfSupport(): Promise<'yes' | 'no' | 'unknown'> {
    const statics = credentialStatics();
    if (!statics || typeof statics.getClientCapabilities !== 'function') return 'unknown';
    try {
        const capabilities = await statics.getClientCapabilities();
        const prf = capabilities?.['extension:prf'];
        return prf === true ? 'yes' : prf === false ? 'no' : 'unknown';
    } catch {
        return 'unknown';
    }
}

/**
 * Tell the passkey provider that a passkey this site made is of no use (it has no PRF secret), so
 * it can remove it rather than leave a stray "Provian wallet" passkey behind. Only where the
 * browser offers it; never throws.
 */
export async function forgetUnusablePasskey(credentialId: Uint8Array): Promise<boolean> {
    const statics = credentialStatics();
    if (!statics || typeof statics.signalUnknownCredential !== 'function') return false;
    // A password manager that intercepts passkey calls may never answer this one; the person is
    // never kept waiting on it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), FORGET_PASSKEY_WAIT_MS); });
    try {
        const answered = Promise.resolve(statics.signalUnknownCredential({ rpId: rpId(), credentialId: toB64Url(credentialId) }))
            .then(() => true, () => false);
        return await Promise.race([answered, gaveUp]);
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

/** How long telling the provider to drop an unusable passkey may take before the screen moves on. */
export const FORGET_PASSKEY_WAIT_MS = 3000;

/**
 * The flags byte of WebAuthn authenticator data. `backupEligible` (BE): the passkey can be synced
 * to the person's other devices (iCloud Keychain, Google Password Manager, a password manager);
 * `backedUp` (BS): it is synced now. A passkey with neither lives on this one device only.
 */
export interface AuthenticatorFlags { userPresent: boolean; userVerified: boolean; backupEligible: boolean; backedUp: boolean }

export function authenticatorFlags(authenticatorData: Uint8Array): AuthenticatorFlags | null {
    if (authenticatorData.length < 37) return null;
    const flags = authenticatorData[32];
    return {
        userPresent: (flags & 0x01) !== 0,
        userVerified: (flags & 0x04) !== 0,
        backupEligible: (flags & 0x08) !== 0,
        backedUp: (flags & 0x10) !== 0,
    };
}

/** Whether a passkey is synced beyond this device (eligible for backup AND backed up now). */
export function passkeyIsSynced(authenticatorData: Uint8Array): boolean {
    const flags = authenticatorFlags(authenticatorData);
    return flags !== null && flags.backupEligible && flags.backedUp;
}

export async function platformAuthenticatorAvailable(): Promise<boolean> {
    if (!webAuthnAvailable()) return false;
    try {
        return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch {
        return false;
    }
}

/**
 * The passkey request waiting on the browser right now, if any. A browser that has no way to make
 * or use the passkey (no Touch ID, Face ID or Windows Hello set up, no passkey app) can wait without
 * drawing anything, so the screen shows how long it has waited and lets the person cancel
 * (PasskeyWaitHost). Cancelling rejects the request as cancelled even if the browser never answers.
 */
let pending: { controller: AbortController; startedAt: number; kind: 'create' | 'get' } | null = null;
const pendingListeners = new Set<() => void>();

export function passkeyRequestStartedAt(): number | null {
    return pending ? pending.startedAt : null;
}

export function onPasskeyRequestChange(listener: () => void): () => void {
    pendingListeners.add(listener);
    return () => { pendingListeners.delete(listener); };
}

/** Set when the person cancelled a passkey creation the browser never answered (see createPasskey). */
let createWentUnanswered = false;

export function cancelPasskeyRequest(): void {
    if (pending?.kind === 'create') createWentUnanswered = true;
    pending?.controller.abort();
}

function notifyPending(): void {
    for (const listener of [...pendingListeners]) listener();
}

/** Run one browser passkey call. `start` is called synchronously, so the click that asked for it still counts. */
async function trackPasskeyRequest<T>(kind: 'create' | 'get', start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    pending?.controller.abort();
    const mine = { controller: new AbortController(), startedAt: Date.now(), kind };
    const cancelled = new Promise<never>((_, reject) => {
        mine.controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('passkey_request_cancelled'), { name: 'AbortError' })), { once: true });
    });
    pending = mine;
    try {
        const request = start(mine.controller.signal);
        notifyPending();
        return await Promise.race([request, cancelled]);
    } finally {
        if (pending === mine) {
            pending = null;
            notifyPending();
        }
    }
}

export function rpId(): string {
    return window.location.hostname;
}


/**
 * The PRF secret's bytes, in whatever form the passkey provider handed them back. The browser gives an
 * ArrayBuffer; a password-manager extension that answers in the page's place may give one made in its
 * own realm (so `instanceof ArrayBuffer` is false), a typed array, a plain array of bytes or base64url
 * text. Anything else is no secret: an array with holes or non-byte entries, a view whose range does
 * not fit its buffer, or any length other than 32 bytes (never truncated, never padded).
 */
export function prfSecretBytes(first: unknown): Uint8Array | null {
    try {
        return prfSecretBytesOf(first);
    } catch {
        // A view whose range does not fit its buffer, or a getter that throws: no secret.
        return null;
    }
}

function prfSecretBytesOf(first: unknown): Uint8Array | null {
    let bytes: Uint8Array | null = null;
    if (typeof first === 'string') {
        try { bytes = fromB64Url(first); } catch { return null; }
    } else if (Object.prototype.toString.call(first) === '[object ArrayBuffer]') {
        bytes = new Uint8Array(first as ArrayBuffer);
    } else if (ArrayBuffer.isView(first)) {
        bytes = new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
    } else if (first !== null && typeof first === 'object' && Object.prototype.toString.call((first as { buffer?: unknown }).buffer) === '[object ArrayBuffer]'
        && typeof (first as { byteLength?: unknown }).byteLength === 'number') {
        const view = first as { buffer: ArrayBuffer; byteOffset?: number; byteLength: number };
        bytes = new Uint8Array(view.buffer, view.byteOffset ?? 0, view.byteLength);
    } else if (Array.isArray(first) && denseByteArray(first)) {
        bytes = Uint8Array.from(first as number[]);
    }
    // A PRF result is exactly 32 bytes: anything shorter or longer is not one, never truncated or padded.
    return bytes && bytes.length === 32 ? bytes.slice() : null;
}

/** Every index present (no holes) and every entry a byte. */
function denseByteArray(values: unknown[]): boolean {
    for (let i = 0; i < values.length; i++) {
        if (!(i in values)) return false;
        const b = values[i];
        if (!Number.isInteger(b) || (b as number) < 0 || (b as number) > 255) return false;
    }
    return true;
}

function prfBytes(credential: PublicKeyCredential): Uint8Array | null {
    const ext = credential.getClientExtensionResults() as { prf?: { results?: { first?: unknown } } };
    return prfSecretBytes(ext.prf?.results?.first);
}

function mapError(err: unknown): never {
    const name = (err as { name?: string })?.name;
    if (name === 'NotAllowedError' || name === 'AbortError') throw new PasskeyCancelledError();
    throw err instanceof Error ? err : new Error(String(err));
}

export interface CreatedPasskey {
    credentialId: Uint8Array;
    prf: Uint8Array | null;
    publicKeySpki: Uint8Array | null;
    publicKeyAlgorithm: number | null;
    /** Synced beyond this device at creation (BE and BS set); null when the browser does not say. */
    synced: boolean | null;
}

/**
 * Make the wallet's passkey. The first attempt also asks for the passkey's PRF secret, so one prompt
 * does it all where the browser supports that. If the person had to cancel an earlier attempt that the
 * browser never answered, this attempt asks in the plainest form browsers accept (one algorithm, PRF
 * switched on but not evaluated at creation); the vault then reads the PRF secret with a second prompt
 * (webVault.createVault). PRF stays switched on even then: a security key can give a PRF secret later
 * only if it was asked to enable one when the passkey was made.
 */
export async function createPasskey(label: string): Promise<CreatedPasskey> {
    if (!webAuthnAvailable()) throw new PasskeyUnavailableError();
    const basic = createWentUnanswered;
    createWentUnanswered = false;
    const userId = crypto.getRandomValues(new Uint8Array(16));
    let credential: PublicKeyCredential | null;
    try {
        credential = await trackPasskeyRequest('create', signal => navigator.credentials.create({
            signal,
            publicKey: {
                rp: { id: rpId(), name: 'Provian' },
                user: { id: bufferOf(userId), name: label, displayName: label },
                challenge: bufferOf(crypto.getRandomValues(new Uint8Array(32))),
                pubKeyCredParams: basic
                    ? [{ type: 'public-key', alg: -7 }]
                    : [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
                authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
                timeout: 120000,
                attestation: 'none',
                extensions: (basic ? { prf: {} } : { prf: { eval: { first: bufferOf(PRF_SALT) } } }) as AuthenticationExtensionsClientInputs,
            },
        })) as PublicKeyCredential | null;
    } catch (err) {
        mapError(err);
    }
    if (!credential) throw new PasskeyCancelledError();
    const response = credential.response as AuthenticatorAttestationResponse;
    const spki = typeof response.getPublicKey === 'function' ? response.getPublicKey() : null;
    const alg = typeof response.getPublicKeyAlgorithm === 'function' ? response.getPublicKeyAlgorithm() : null;
    const authData = typeof response.getAuthenticatorData === 'function' ? new Uint8Array(response.getAuthenticatorData()) : null;
    return {
        credentialId: new Uint8Array(credential.rawId),
        prf: prfBytes(credential),
        publicKeySpki: spki ? new Uint8Array(spki) : null,
        publicKeyAlgorithm: alg,
        synced: authData ? passkeyIsSynced(authData) : null,
    };
}

export interface PasskeyAssertion {
    credentialId: Uint8Array;
    prf: Uint8Array | null;
    authenticatorData: Uint8Array;
    clientDataJSON: Uint8Array;
    signature: Uint8Array;
}

/**
 * Ask for the passkey. `allow` limits the choice to known credentials (this browser's vault);
 * omit it to let the person pick any Provian passkey (restoring on a new computer).
 */
export async function getPasskey(options: { allow?: Uint8Array[]; challenge?: Uint8Array } = {}): Promise<PasskeyAssertion> {
    if (!webAuthnAvailable()) throw new PasskeyUnavailableError();
    let credential: PublicKeyCredential | null;
    try {
        credential = await trackPasskeyRequest('get', signal => navigator.credentials.get({
            signal,
            publicKey: {
                rpId: rpId(),
                challenge: bufferOf(options.challenge ?? crypto.getRandomValues(new Uint8Array(32))),
                userVerification: 'required',
                timeout: 120000,
                ...(options.allow?.length
                    ? { allowCredentials: options.allow.map(id => ({ type: 'public-key' as const, id: bufferOf(id) })) }
                    : {}),
                extensions: { prf: { eval: { first: bufferOf(PRF_SALT) } } } as AuthenticationExtensionsClientInputs,
            },
        })) as PublicKeyCredential | null;
    } catch (err) {
        mapError(err);
    }
    if (!credential) throw new PasskeyCancelledError();
    const response = credential.response as AuthenticatorAssertionResponse;
    return {
        credentialId: new Uint8Array(credential.rawId),
        prf: prfBytes(credential),
        authenticatorData: new Uint8Array(response.authenticatorData),
        clientDataJSON: new Uint8Array(response.clientDataJSON),
        signature: new Uint8Array(response.signature),
    };
}

export const credentialIdString = (id: Uint8Array): string => toB64Url(id);
