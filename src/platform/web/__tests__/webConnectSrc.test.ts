/**
 * The web app may only reach origins its Content-Security-Policy lists in connect-src. Every chain
 * endpoint the wallet itself calls (the protocol check's two Base operators, each chain's primary and
 * fallback RPC) must be listed, or the browser blocks the call: a blocked second Base operator made
 * the protocol check, and with it the wallet's sign-in signature, fail on the web.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..', '..', '..', '..');
const nginx = readFileSync(join(root, 'web-app', 'nginx.conf'), 'utf8');
const connectSrc = (nginx.match(/connect-src ([^;]*);/) ?? [])[1] ?? '';

/** Origins the wallet's chain code calls on mainnet (testnets, faucets and explorers are not web-app traffic). */
function chainOrigins(): string[] {
    const sources = ['src/core/protocol/runtime.ts', 'src/core/chains/evm/config.ts'].map(f => readFileSync(join(root, f), 'utf8'));
    const origins = new Set<string>();
    for (const source of sources) {
        for (const match of source.matchAll(/'(https:\/\/[^'/]+)([^']*)'/g)) {
            const origin = match[1];
            if (/sepolia|devnet|testnet|faucet|scan\.|explorer|app\.optimism\.io/.test(match[0])) continue;
            origins.add(origin);
        }
    }
    return [...origins].sort();
}

function allowed(origin: string, policy: string): boolean {
    return policy.split(/\s+/).some(source => source === origin
        || (source.startsWith('https://*.') && origin.endsWith(source.slice('https://*'.length))));
}

describe('the web app may reach every chain endpoint the wallet calls', () => {
    it('lists each one in connect-src (and checks a real population)', () => {
        const origins = chainOrigins();
        expect(origins).toContain('https://base.drpc.org');
        expect(origins.length).toBeGreaterThanOrEqual(6);
        expect(origins.filter(origin => !allowed(origin, connectSrc))).toEqual([]);
    });

    it('RED: a policy without the second Base operator is caught', () => {
        const without = connectSrc.replace('https://base.drpc.org', '');
        expect(chainOrigins().filter(origin => !allowed(origin, without))).toEqual(['https://base.drpc.org']);
    });
});
