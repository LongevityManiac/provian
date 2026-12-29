/** Additional wallet routes available on Android and web. */
export const PLATFORM_SERVICES = {
    zerox: {
        name: '0x Swap',
        proxyPath: 'zerox',
        enabled: true,
    },
    lifi: {
        name: 'LI.FI',
        proxyPath: 'lifi',
        enabled: true,
    },
    jupiter: {
        name: 'Jupiter',
        proxyPath: 'jupiter',
        enabled: true,
    },
};

export abstract class PlatformProxyRoutes {
    abstract getProxyUrl(service: keyof typeof PLATFORM_SERVICES, path: string): Promise<string>;

    /**
     * Get proxy URL for 0x Swap API (v2 allowance-holder flow).
     * Original: https://api.0x.org/swap/{endpoint} with 0x-api-key + 0x-version:v2 headers
     * Proxy: {BACKEND}/api/proxy/zerox/{endpoint}
     */
    async getZeroXUrl(endpoint: string): Promise<string> {
        return this.getProxyUrl('zerox', endpoint);
    }
}
