/**
 * A wallet whose first registration failed registers at the next approved unlock.
 *
 * Reproduces the production state of 2026-12-08: the browser's relay account was created by the
 * wallet-signed sign-in (so the device holds that account's credentials and the permission to
 * sign the address proof for it), the relay has no wallet record (every proof-free registration
 * answers 428), and the person unlocks, while the public Base endpoints the app's live protocol
 * check reads are rate-limited. The address proof is a relay-only message, so it must be signed
 * without that read; when it was not, the proof was never sent and the wallet never registered.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ethers } from 'ethers';
import { withBiometricAction, assertBiometricAction } from '../../core/security/biometricAction';

const { memory, secure, wallet } = vi.hoisted(() => ({
    memory: new Map<string, string>(),
    secure: new Map<string, string>(),
    wallet: { address: null as string | null },
}));
vi.mock('expo-modules-core', async importOriginal => ({ ...(await importOriginal<typeof import('expo-modules-core')>()), requireOptionalNativeModule: () => null }));
vi.mock('../NotificationService', () => ({ default: { getBackendUrl: async () => 'https://relay.test', getPushToken: async () => null } }));
vi.mock('../../store/walletStore', () => ({ useWalletStore: { getState: () => ({ address: wallet.address }) } }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
    getItem: async (k: string) => memory.get(k) ?? null,
    setItem: async (k: string, v: string) => { memory.set(k, v); },
    removeItem: async (k: string) => { memory.delete(k); },
    multiSet: async () => undefined,
    multiRemove: async () => undefined,
} }));
vi.mock('expo-secure-store', () => ({
    getItemAsync: async (k: string) => secure.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => { secure.set(k, v); },
    deleteItemAsync: async (k: string) => { secure.delete(k); },
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
}));
const KEY = `0x${'42'.repeat(32)}`;
vi.mock('../../core/wallet/SeedManager', () => ({ default: {
    getEVMPrivateKey: vi.fn(async (action: unknown) => { assertBiometricAction(action as never); return KEY; }),
    getMnemonic: vi.fn(async (action: unknown) => { assertBiometricAction(action as never); return 'legal winner thank year wave sausage worth useful legal winner thank yellow'; }),
} }));
// The public Base endpoints answer 429: any live protocol read fails.
vi.mock('../../core/protocol/runtime', () => ({ ownerChainNetwork: () => ({
    rpcs: [], deployment: async () => { throw new Error('base.drpc.org HTTP 429'); },
}) }));
const fetchMock = vi.fn();
vi.mock('../../core/network/apiFetch', () => ({ apiFetch: (...args: unknown[]) => fetchMock(...args), default: (...args: unknown[]) => fetchMock(...args) }));

import RelayAPIService from '../RelayAPIService';

const svc = RelayAPIService as unknown as {
    setAuthSecret: (s: string, u: string) => Promise<void>;
    recordAddressProofAuthorization: (a: { address: string; userId: string | null }) => Promise<void>;
    userId: string | null;
    authSecret: string | null;
    recoveryInFlight: unknown;
};
const ADDRESS = new ethers.Wallet(KEY).address;

function res(status: number, body: unknown): Response {
    const r = { ok: status >= 200 && status < 300, status, json: async () => body, headers: new Headers() };
    return { ...r, clone: () => r } as unknown as Response;
}

beforeEach(() => {
    memory.clear(); secure.clear(); fetchMock.mockReset();
    wallet.address = ADDRESS;
    svc.userId = null; svc.authSecret = null; svc.recoveryInFlight = null;
});

describe('registration at an approved unlock', () => {
    it('signs the address proof and registers when the relay has no record yet', async () => {
        await svc.setAuthSecret('a'.repeat(64), 'user_web');
        await svc.recordAddressProofAuthorization({ address: ADDRESS, userId: 'user_web' });
        const bodies: Array<Record<string, unknown>> = [];
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
            if (String(url).endsWith('/v1/wallet/human/register')) {
                const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
                bodies.push(body);
                return body.address_proof ? res(201, { walletId: 'wallet_new' }) : res(428, { error: 'address_proof_required' });
            }
            return res(200, {});
        });
        const ok = await withBiometricAction('Unlock', action => RelayAPIService.ensureHumanWalletRegistered(ADDRESS, undefined, action));
        expect(bodies.map(b => !!b.address_proof)).toEqual([false, true]);
        expect(ok).toBe(true);
    });

    it('signs in again first when the device holds no proof permission, still with no live protocol read', async () => {
        // No stored permission: the app re-signs in with the wallet key (the relay sign-in proof),
        // which records the permission, then signs the registration proof. Both are relay-only
        // proofs; with the public endpoints down, either one through the live read failed.
        await svc.setAuthSecret('a'.repeat(64), 'user_web');
        const calls: string[] = [];
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
            const path = String(url).replace('https://relay.test', '');
            const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
            if (path === '/v1/users/recover') {
                calls.push('recover');
                return res(201, { user_id: 'user_web', auth_secret: 'b'.repeat(64), recovered: true });
            }
            if (path === '/v1/wallet/human/register') {
                calls.push(body.address_proof ? 'register+proof' : 'register');
                return body.address_proof ? res(201, { walletId: 'wallet_new' }) : res(428, { error: 'address_proof_required' });
            }
            return res(200, {});
        });
        const ok = await withBiometricAction('Unlock', action => RelayAPIService.ensureHumanWalletRegistered(ADDRESS, undefined, action));
        expect(calls).toEqual(['register', 'recover', 'register+proof']);
        expect(ok).toBe(true);
    });
});

