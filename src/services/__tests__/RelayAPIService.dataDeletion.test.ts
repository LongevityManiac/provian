/** Account deletion binds the start request to the exact receipt and checks it after sign-out. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

vi.mock('../NotificationService', () => ({
    default: { getBackendUrl: async () => 'https://relay.test', getPushToken: async () => null },
}));
vi.mock('../../core/network/apiFetch', () => ({ apiFetch: vi.fn(), default: vi.fn() }));
const secure = vi.hoisted(() => new Map<string, string>());
vi.mock('expo-secure-store', () => ({
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device',
    getItemAsync: async (key: string) => secure.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { secure.set(key, value); },
    deleteItemAsync: async (key: string) => { secure.delete(key); },
}));
vi.mock('../../store/walletStore', () => ({ useWalletStore: { getState: () => ({ address: '0x' + '11'.repeat(20) }) } }));
// Every approval check passes, so the ONLY thing that can keep a recovery from running on this path
// is the path itself (it sends with retryOnAuth = false), not a missing biometric approval.
vi.mock('../../core/security/biometricAction', () => ({
    assertBiometricAction: () => undefined,
    isBiometricActionValid: () => true,
    withBiometricAction: async (_reason: string, fn: (a: unknown) => Promise<unknown>) => fn({ nativeId: null }),
}));

import RelayAPIService from '../RelayAPIService';
import { apiFetch } from '../../core/network/apiFetch';

const SECRET = 'device-relay-secret';
const USER = 'user_deletion_fixture';
const DEVICE = 'device_0123456789abcdef0123456789abcdef';
const RECEIPT = `${'a'.repeat(64)}.${'b'.repeat(64)}`;

const svc = RelayAPIService as unknown as {
    getAuthSecret(): Promise<string | null>; getUserId(): Promise<string | null>; getDeviceId(): Promise<string>;
    recoverRelayCredentials(...args: unknown[]): Promise<unknown>; registerUser(...args: unknown[]): Promise<unknown>;
};
const fetchMock = apiFetch as unknown as ReturnType<typeof vi.fn>;

type Verdict = { ok: true; userId: string; deviceId: string } | { ok: false; error: string };

/** The relay verifier's checks, in its order (wallet-auth.ts verifyWalletAuthTokenWithBinding). */
function verifyLikeRelay(token: string, binding: { method: string; path: string; bodyHash: string }, secret: string): Verdict {
    const dot = token.lastIndexOf('.');
    if (dot < 0) return { ok: false, error: 'Invalid token format' };
    const payloadB64 = token.slice(0, dot), sig = token.slice(dot + 1);
    const p = JSON.parse(Buffer.from(payloadB64, 'base64').toString()) as Record<string, unknown>;
    if (!p.sub || !p.jti || !p.mth || !p.pth || !p.bh || !p.device_id) return { ok: false, error: 'Incomplete token payload' };
    if (typeof p.exp !== 'number' || Date.now() > p.exp || p.exp - Date.now() > 15 * 60 * 1000) return { ok: false, error: 'Token expiry' };
    const expected = createHmac('sha256', secret).update(payloadB64).digest('hex');
    if (!/^[0-9a-f]{64}$/.test(sig) || !timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) return { ok: false, error: 'Invalid token signature' };
    if (p.mth !== binding.method) return { ok: false, error: 'Token method mismatch' };
    if (String(p.pth).replace(/\/+$/, '').toLowerCase() !== binding.path.replace(/\/+$/, '').toLowerCase()) return { ok: false, error: 'Token path mismatch' };
    if (p.bh !== binding.bodyHash) return { ok: false, error: 'Token body hash mismatch' };
    return { ok: true, userId: String(p.sub), deviceId: String(p.device_id) };
}

function answer(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('RelayAPIService.requestDataDeletion', () => {
    let recover: ReturnType<typeof vi.fn>;
    let register: ReturnType<typeof vi.fn>;
    beforeEach(() => {
        vi.restoreAllMocks();
        secure.clear();
        fetchMock.mockReset();
        vi.spyOn(svc, 'getAuthSecret').mockResolvedValue(SECRET);
        vi.spyOn(svc, 'getUserId').mockResolvedValue(USER);
        vi.spyOn(svc, 'getDeviceId').mockResolvedValue(DEVICE);
        recover = vi.spyOn(svc, 'recoverRelayCredentials').mockResolvedValue({}) as unknown as ReturnType<typeof vi.fn>;
        register = vi.spyOn(svc, 'registerUser').mockResolvedValue({}) as unknown as ReturnType<typeof vi.fn>;
    });

    it('saves the receipt before a signed deletion request and treats acceptance as pending', async () => {
        fetchMock.mockResolvedValueOnce(answer(200, { receipt: RECEIPT })).mockImplementationOnce(async () => {
            expect([...secure.values()]).toContain(JSON.stringify({ userId: USER, receipt: RECEIPT }));
            return answer(202, { state: 'pending' });
        });
        expect(await RelayAPIService.requestDataDeletion()).toBe('pending');
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
        expect(url).toBe('https://relay.test/v1/user/data');
        expect(init.method).toBe('DELETE');
        expect(JSON.parse(String(init.body))).toEqual({ deletion_protocol: 2, receipt: RECEIPT });
        const bodyHash = createHash('sha256').update(String(init.body)).digest('hex');
        const token = new Headers(init.headers).get('authorization')!.slice('Bearer '.length);
        expect(verifyLikeRelay(token, { method: 'DELETE', path: '/v1/user/data', bodyHash }, SECRET))
            .toEqual({ ok: true, userId: USER, deviceId: DEVICE });
        expect(verifyLikeRelay(token, { method: 'DELETE', path: '/v1/user/data', bodyHash }, 'another-secret'))
            .toMatchObject({ ok: false, error: 'Invalid token signature' });
        expect(verifyLikeRelay(token, { method: 'DELETE', path: '/v1/user/devices', bodyHash }, SECRET))
            .toMatchObject({ ok: false, error: 'Token path mismatch' });
    });

    it('recovers the confirmed result after a lost acknowledgement and revoked credentials', async () => {
        fetchMock.mockResolvedValueOnce(answer(200, { receipt: RECEIPT })).mockRejectedValueOnce(new Error('offline'));
        expect(await RelayAPIService.requestDataDeletion()).toBe('unknown');
        vi.spyOn(svc, 'getAuthSecret').mockResolvedValue(null);
        fetchMock.mockReset().mockResolvedValueOnce(answer(200, { state: 'deleted' }));
        expect(await RelayAPIService.requestDataDeletion()).toBe('deleted');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe('https://relay.test/v1/user/data/status');
        expect(new Headers(init.headers).get('authorization')).toBe(`DeletionReceipt ${RECEIPT}`);
        expect(recover).not.toHaveBeenCalled();
        expect(register).not.toHaveBeenCalled();
    });

    it('RED: a 401 for any other reason (e.g. a rotated secret) → no_access, and still never recovers', async () => {
        fetchMock.mockResolvedValue(answer(401, { error: 'Invalid token signature' }));
        expect(await RelayAPIService.requestDataDeletion()).toBe('no_access');
        expect(recover).not.toHaveBeenCalled();
        expect(register).not.toHaveBeenCalled();
    });

    it('a gone-account 401 is not confirmation that the deletion completed', async () => {
        fetchMock.mockResolvedValue(answer(401, { error: 'Auth secret not configured. Re-register device.' }));
        expect(await RelayAPIService.requestDataDeletion()).toBe('no_access');
        expect(recover).not.toHaveBeenCalled();
    });

    it('a 500 (possibly after part of the data was deleted) → not_finished', async () => {
        fetchMock.mockResolvedValue(answer(500, { error: 'Internal server error' }));
        expect(await RelayAPIService.requestDataDeletion()).toBe('not_finished');
    });

    it('a timeout or network error → unknown (the relay may have finished), never thrown into the screen', async () => {
        fetchMock.mockRejectedValue(new DOMException('The operation was aborted.', 'AbortError'));
        await expect(RelayAPIService.requestDataDeletion()).resolves.toBe('unknown');
        fetchMock.mockReset();
        fetchMock.mockRejectedValue(new Error('offline'));
        await expect(RelayAPIService.requestDataDeletion()).resolves.toBe('unknown');
    });

    it('with no relay credentials on this phone, nothing is sent, nothing is recovered → no_access', async () => {
        vi.spyOn(svc, 'getAuthSecret').mockResolvedValue(null);
        expect(await RelayAPIService.requestDataDeletion()).toBe('no_access');
        expect(fetchMock).not.toHaveBeenCalled();
        expect(recover).not.toHaveBeenCalled();
        expect(register).not.toHaveBeenCalled();
    });
});
