/**
 * A person proves their own GitLab/Bitbucket account (Earn → the forge's connect screen).
 *
 * The token goes to the relay's proof route in one wallet-auth request and nowhere else:
 *   POST /v1/agent-attribution/author-mappings/forge-identity  {provider, token}
 * RED controls: a relay refusal surfaces its own error code and never a proof; a 2xx
 * answer without `ok: true` is not a proof; a network failure never echoes its text.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../NotificationService', () => ({
    default: {
        getBackendUrl: async () => 'https://relay.test',
        getPushToken: async () => null,
    },
}));

vi.mock('../../core/network/apiFetch', () => ({
    apiFetch: vi.fn(),
    default: vi.fn(),
}));

import RelayAPIService from '../RelayAPIService';

type AuthFetch = (endpoint: string, options?: RequestInit, retryOnAuth?: boolean) => Promise<Response>;
const svc = RelayAPIService as unknown as { makeAuthenticatedRequest: AuthFetch };

function spyAuth(init: { ok: boolean; status: number; body: unknown }) {
    return vi.spyOn(svc, 'makeAuthenticatedRequest')
        .mockResolvedValue({ ok: init.ok, status: init.status, json: async () => init.body } as unknown as Response);
}

describe('RelayAPIService.proveForgeIdentity', () => {
    beforeEach(() => vi.restoreAllMocks());

    it('POSTs {provider, token} to the proof route and returns what the forge confirmed', async () => {
        const spy = spyAuth({ ok: true, status: 201, body: { ok: true, provider: 'gitlab', account_id: '42', username: 'dev', verified_email_count: 2 } });
        const result = await RelayAPIService.proveForgeIdentity('gitlab', 'glpat-0123456789abcdef');
        expect(result).toEqual({ ok: true, username: 'dev', verifiedEmailCount: 2 });
        expect(spy).toHaveBeenCalledTimes(1);
        const [endpoint, options] = spy.mock.calls[0];
        expect(endpoint).toBe('/v1/agent-attribution/author-mappings/forge-identity');
        expect(options?.method).toBe('POST');
        expect(JSON.parse(String(options?.body))).toEqual({ provider: 'gitlab', token: 'glpat-0123456789abcdef' });
    });

    it('RED: a refusal surfaces its code, never a proof', async () => {
        spyAuth({ ok: false, status: 403, body: { error: 'forge_account_not_a_person' } });
        expect(await RelayAPIService.proveForgeIdentity('bitbucket', 'me@example.com:token123'))
            .toEqual({ ok: false, status: 403, code: 'forge_account_not_a_person' });
    });

    it('RED: a 2xx answer without ok:true is not a proof', async () => {
        spyAuth({ ok: true, status: 200, body: { username: 'dev' } });
        expect((await RelayAPIService.proveForgeIdentity('gitlab', 'glpat-0123456789abcdef')).ok).toBe(false);
    });

    it('a network failure never echoes its text (it could carry the request)', async () => {
        vi.spyOn(svc, 'makeAuthenticatedRequest').mockRejectedValue(new Error('POST body token=glpat-secret'));
        expect(await RelayAPIService.proveForgeIdentity('gitlab', 'glpat-secret-0123'))
            .toEqual({ ok: false, status: 0, code: 'network_error' });
    });
});

describe('the connect screen keeps the token only in a secure field until it is sent', () => {
    const screen = readFileSync(`${process.cwd()}/src/screens/Earn/ForgeConnectScreen.tsx`, 'utf8');
    const proof = screen.slice(screen.indexOf('const ForgeIdentityProof'), screen.indexOf('// ─── GitHub handoff sub-view'));

    it('shows the proof for GitLab and Bitbucket, clears the field before sending, and stores nothing', () => {
        expect(proof.length).toBeGreaterThan(0);
        expect(screen).toContain('<ForgeIdentityProof provider={provider} />');
        expect(proof).toContain('secureTextEntry');
        const cleared = proof.indexOf("setToken('')");
        expect(cleared).toBeGreaterThan(0);
        expect(cleared).toBeLessThan(proof.indexOf('RelayAPIService.proveForgeIdentity'));
        expect(proof).not.toMatch(/AsyncStorage|SecureStore|Clipboard/);
    });
});
