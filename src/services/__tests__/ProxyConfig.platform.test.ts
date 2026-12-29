import { afterEach, describe, expect, it, vi } from 'vitest';

const { sign, fetch, backend } = vi.hoisted(() => ({
    sign: vi.fn(async () => 'test-auth'),
    fetch: vi.fn(async () => ({ ok: true })),
    backend: vi.fn(async () => 'https://relay.invalid'),
}));
vi.mock('../NotificationService', () => ({ default: { getBackendUrl: backend } }));
vi.mock('../RelayAPIService', () => ({ default: { getSignedAuthToken: sign } }));
vi.mock('../../core/network/apiFetch', () => ({ apiFetch: fetch }));
vi.mock('../../store/walletStore', () => ({
    useWalletStore: { getState: () => ({ isAuthenticated: false }), subscribe: vi.fn() },
}));

const providers = ['zerox', 'lifi', 'jupiter'] as const;

describe('wallet proxy service inclusion at build time', () => {
    afterEach(() => {
        vi.doUnmock('../proxyRoutes');
        vi.resetModules();
        vi.clearAllMocks();
    });

    it('iOS refuses each exchange before URL lookup, signing or network access', async () => {
        vi.doMock('../proxyRoutes', () => import('../proxyRoutes.ios'));
        const { default: proxy } = await import('../ProxyConfig');
        expect(proxy.getEnabledServices()).toEqual(['alchemy', 'explorer', 'prices']);
        expect('getZeroXUrl' in proxy).toBe(false);
        for (const provider of providers) {
            expect(proxy.isServiceEnabled(provider)).toBe(false);
            await expect(proxy.proxyFetch(provider, 'quote')).rejects.toThrow('not enabled');
        }
        expect(backend).not.toHaveBeenCalled();
        expect(sign).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(await proxy.getAlchemyRpcUrl('base-mainnet')).toBe('https://relay.invalid/api/proxy/alchemy/rpc/base-mainnet');
        expect(await proxy.getSolanaRpcUrl('solana-mainnet')).toBe('https://relay.invalid/api/proxy/alchemy/rpc/solana-mainnet');
        await proxy.proxyFetch('prices', 'tokens');
        expect(sign).toHaveBeenCalledWith('GET', '/api/proxy/prices/tokens', undefined);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('Android and web retain all three routes and the guarded 0x URL builder', async () => {
        const { default: proxy, ProxyPathTraversalError } = await import('../ProxyConfig');
        for (const provider of providers) {
            expect(proxy.isServiceEnabled(provider)).toBe(true);
            expect(await proxy.getProxyUrl(provider, 'quote')).toBe(`https://relay.invalid/api/proxy/${provider}/quote`);
        }
        expect(await proxy.getZeroXUrl('allowance-holder/quote')).toBe('https://relay.invalid/api/proxy/zerox/allowance-holder/quote');
        await expect(proxy.getZeroXUrl('../quote')).rejects.toBeInstanceOf(ProxyPathTraversalError);
    });
});
