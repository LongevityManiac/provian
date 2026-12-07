/**
 * The web app may only reach origins its Content-Security-Policy lists in connect-src. Every chain
 * endpoint the wallet itself calls (the protocol check's two Base operators, each chain's primary and
 * fallback RPC) must be listed, or the browser blocks the call: a blocked second Base operator made
 * the protocol check, and with it the wallet's sign-in signature, fail on the web.
 *
 * WalletConnect is listed by the exact hosts its installed SDK calls (no wildcard), and a
 * third-party presentation requester — whose own origin can never be listed in advance — is still
 * verifiable in the browser: the page asks the relay for the requester's key.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { utf8ToBytes } from '@noble/hashes/utils';
import {
    challengeSigningString,
    fetchRequesterKeysHttps,
    requesterKeyFetcher,
    verifyChallengeEnvelope,
    type ChallengeEnvelope,
    type KeyFetch,
} from '../../../core/presentation/challengeEnvelope';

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
        || (/^(https|wss):\/\/\*\./.test(source) && origin.startsWith(source.split('*')[0]) && origin.endsWith(source.slice(source.indexOf('*') + 1))));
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

/** Every WalletConnect / Reown origin written into the installed SDK's shipped JavaScript. */
function walletConnectSdkOrigins(): string[] {
    const origins = new Set<string>();
    const walk = (dir: string): void => {
        for (const name of readdirSync(dir)) {
            const path = join(dir, name);
            const info = statSync(path);
            if (info.isDirectory()) walk(path);
            else if (/\.(c|m)?js$/.test(name) && dir.includes(`${join('', 'dist')}`)) {
                for (const m of readFileSync(path, 'utf8').matchAll(/(https|wss):\/\/[a-z0-9.-]*(?:walletconnect\.(?:com|org)|reown\.com)/g)) origins.add(m[0]);
            }
        }
    };
    walk(join(root, 'node_modules', '@walletconnect'));
    // Documentation and marketing links in error strings are not calls the SDK makes.
    return [...origins].filter(o => !/\/\/(docs\.|cloud\.)|\/\/(walletconnect\.(com|org)|reown\.com)$/.test(o)).sort();
}

describe('WalletConnect is listed by exact host', () => {
    it('allows every host the installed SDK calls (and checks a real population)', () => {
        const origins = walletConnectSdkOrigins();
        expect(origins).toContain('wss://relay.walletconnect.org');
        expect(origins.length).toBeGreaterThanOrEqual(5);
        expect(origins.filter(origin => !allowed(origin, connectSrc))).toEqual([]);
    });

    it('lists no wildcard host anywhere in connect-src', () => {
        expect(connectSrc.split(/\s+/).filter(source => source.includes('*'))).toEqual([]);
    });

    it('RED: a policy without the WalletConnect relay is caught', () => {
        const without = connectSrc.replace('wss://relay.walletconnect.org', '');
        expect(walletConnectSdkOrigins().filter(origin => !allowed(origin, without))).toEqual(['wss://relay.walletconnect.org']);
    });
});

// ── A third-party presentation requester, verified from the browser ───────────────────────────────

const REQUESTER = 'gate.thirdparty-example.com';
const RELAY_ORIGIN = 'https://api.provian.ai';
/** The relay path the app calls (the single source: RelayAPIService.fetchPresentationRequesterKeys). */
const relayKeysPath = ((readFileSync(join(root, 'src/services/RelayAPIService.ts'), 'utf8')
    .match(/async fetchPresentationRequesterKeys[\s\S]*?makeAuthenticatedRequest\('([^']+)'/) ?? [])[1]) ?? '';

const secret = ed25519.utils.randomPrivateKey();
const keyDoc = { keys: [{ kty: 'OKP', crv: 'Ed25519', x: Buffer.from(ed25519.getPublicKey(secret)).toString('base64url'), kid: 'k1' }] };
const unsigned = {
    v: 1 as const,
    audience: REQUESTER,
    challenge: 'a'.repeat(64),
    issuedAt: 1790000000,
    expiresAt: 1790000900,
    requester: { type: 'domain' as const, id: REQUESTER, kid: 'k1' },
};
const envelope: ChallengeEnvelope = {
    ...unsigned,
    sig: Buffer.from(ed25519.sign(utf8ToBytes(challengeSigningString(unsigned)), secret)).toString('base64url'),
};

/** fetch as the browser runs it under the deployed CSP: an origin connect-src does not list is refused. */
const cspFetch = async (url: string): Promise<Awaited<ReturnType<KeyFetch>>> => {
    const origin = new URL(url).origin;
    if (!allowed(origin, connectSrc)) throw new TypeError(`Refused to connect to ${origin}: Content Security Policy`);
    const answers: Record<string, unknown> = {
        [`https://${REQUESTER}/.well-known/provian-requester.json`]: keyDoc,
        [`${RELAY_ORIGIN}${relayKeysPath}`]: keyDoc,
    };
    const body = answers[url];
    if (body === undefined) return { ok: false, status: 404, url, headers: { get: () => null }, text: async () => '' };
    return { ok: true, status: 200, url, headers: { get: () => null }, text: async () => JSON.stringify(body) };
};
/** The relay leg, sent to the relay's own origin through the same CSP-bound fetch. */
const viaRelay = async (_domain: string): Promise<unknown> => {
    const res = await cspFetch(`${RELAY_ORIGIN}${relayKeysPath}`);
    if (!res.ok) throw new Error(`requester_key_http_${res.status}`);
    return JSON.parse(await res.text());
};

describe('a third-party presentation requester verifies in the browser', () => {
    it('binds to the relay route the app calls and the relay serves', () => {
        expect(relayKeysPath).toBe('/v1/wallet/present/requester-keys');
        const router = readFileSync(join(root, 'provian-backend/src/routes/wallet-presentation.ts'), 'utf8');
        expect(router).toContain(`router.post('${relayKeysPath.replace('/v1/wallet', '')}'`);
        expect(readFileSync(join(root, 'provian-backend/src/server.ts'), 'utf8')).toContain("app.use('/v1/wallet', authenticate, createWalletPresentationRouter(");
    });

    it('the web key source reaches the requester\'s key under the CSP, and the signature verifies', async () => {
        const verdict = await verifyChallengeEnvelope(envelope, { fetchRequesterKeys: requesterKeyFetcher('web', viaRelay), nowSeconds: 1790000500 });
        expect(verdict.status).toBe('verified');
    });

    it('RED: fetching the requester\'s own origin from the page is blocked by the CSP', async () => {
        expect(allowed(`https://${REQUESTER}`, connectSrc)).toBe(false);
        const direct = (domain: string) => fetchRequesterKeysHttps(domain, { fetchImpl: (u) => cspFetch(u) });
        const verdict = await verifyChallengeEnvelope(envelope, { fetchRequesterKeys: direct, nowSeconds: 1790000500 });
        expect(verdict).toMatchObject({ status: 'invalid', reason: 'requester_key_unreachable' });
        // The phone app keeps the direct fetch (no CSP there).
        expect(requesterKeyFetcher('ios', viaRelay, direct)).toBe(direct);
    });

    it('a relay answer whose key does not sign the challenge is still refused', async () => {
        const other = { keys: [{ ...keyDoc.keys[0], x: Buffer.from(ed25519.getPublicKey(ed25519.utils.randomPrivateKey())).toString('base64url') }] };
        const verdict = await verifyChallengeEnvelope(envelope, { fetchRequesterKeys: requesterKeyFetcher('web', async () => other), nowSeconds: 1790000500 });
        expect(verdict).toMatchObject({ status: 'invalid', reason: 'bad_signature' });
    });

    it('a domain the app must never fetch is refused before the relay is asked', async () => {
        let asked = false;
        const fetcher = requesterKeyFetcher('web', async () => { asked = true; return keyDoc; });
        await expect(fetcher('localhost')).rejects.toThrow('requester_domain_refused');
        expect(asked).toBe(false);
    });
});
