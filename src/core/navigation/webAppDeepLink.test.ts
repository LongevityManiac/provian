import { describe, it, expect } from 'vitest';
import { deepLinkValidator, isPromiseImportLink, isWebAppLink, matchesPath } from './deepLinkValidator';
import { encryptPromisePayload, decryptPromisePayload, buildPromiseShareUrls } from '../promises/PromiseShareCrypto';
import type { PromiseQRPayload } from '../promises/PromiseService';
// The website builds the web-app links this validator reads: one test binds both ends.
import { webAppPromiseUrl, webAppInviteUrl, canOpenNativeApp } from '../../../provian-website/src/lib/webAppLinks';
import { readInviteFromSearch } from '../../../provian-website/src/lib/inviteCarry';

const KEY = 'A'.repeat(43);
const D = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAh';
const INVITE = 'inv_0123456789abcdef';
const WALLET = 'wallet_aw_0123-4567-89ab';

const PAYLOAD: PromiseQRPayload = {
    version: 2,
    promiseId: 'promise-uuid-123',
    theyGave: 'Tamales',
    theyOwe: '50 pesos',
    who: 'Bob',
    creatorAddress: '0xCreatorAddressAbCdEf',
    creatorName: 'Alice',
    dueDate: 1893456000000,
    creatorSignature: 'deadbeefcafefeed'.repeat(4),
    timestamp: 1750000000000,
};

describe('web app (app.provian.ai) deep links', () => {
    it('accepts the promise form: d in params, the key only in the fragment', () => {
        const parsed = deepLinkValidator(`https://app.provian.ai/p#d=${D}&k=${KEY}`);
        expect(parsed).not.toBeNull();
        expect(isPromiseImportLink(parsed!)).toBe(true);
        expect(isWebAppLink(parsed!)).toBe(true);
        expect(parsed!.params).toEqual({ d: D });
        expect(new URLSearchParams(parsed!.fragment).get('k')).toBe(KEY);
        expect(parsed!.rawUrl).toBe('https://app.provian.ai/p');
    });

    it('accepts the invitation form and routes it like provian://link', () => {
        const parsed = deepLinkValidator(`https://app.provian.ai/link#invite=${INVITE}&agent_wallet=${WALLET}`);
        expect(parsed).not.toBeNull();
        expect(isPromiseImportLink(parsed!)).toBe(false);
        expect(matchesPath(parsed!, '/link')).toBe(true);
        expect(parsed!.params).toEqual({ invite: INVITE, agent_wallet: WALLET });
        expect(parsed!.fragment).toBe('');
    });

    it('accepts one trailing slash and either fragment order', () => {
        expect(deepLinkValidator(`https://app.provian.ai/p/#k=${KEY}&d=${D}`)?.params).toEqual({ d: D });
        expect(deepLinkValidator(`https://app.provian.ai/link/#agent_wallet=${WALLET}&invite=${INVITE}`)).not.toBeNull();
    });

    it('RED: refuses a query string (it would have reached the server)', () => {
        expect(deepLinkValidator(`https://app.provian.ai/p?d=${D}#k=${KEY}`)).toBeNull();
        expect(deepLinkValidator(`https://app.provian.ai/p?x=1#d=${D}&k=${KEY}`)).toBeNull();
        expect(deepLinkValidator(`https://app.provian.ai/link?invite=${INVITE}&agent_wallet=${WALLET}`)).toBeNull();
    });

    it('RED: refuses any other path on app.provian.ai, and look-alike hosts', () => {
        for (const url of [
            `https://app.provian.ai/#d=${D}&k=${KEY}`,
            `https://app.provian.ai/add-phone#d=${D}&k=${KEY}`,
            `https://app.provian.ai/p/extra#d=${D}&k=${KEY}`,
            `https://app.provian.ai/linkx#invite=${INVITE}&agent_wallet=${WALLET}`,
            `https://app.provian.ai.evil.com/p#d=${D}&k=${KEY}`,
            `https://evilapp.provian.ai/p#d=${D}&k=${KEY}`,
            `https://app.provian.ai@evil.com/p#d=${D}&k=${KEY}`,
            `http://app.provian.ai/p#d=${D}&k=${KEY}`,
            `https://provian.ai/link#invite=${INVITE}&agent_wallet=${WALLET}`,
        ]) {
            expect(deepLinkValidator(url), url).toBeNull();
        }
    });

    it('RED: refuses a missing, repeated, unknown or misshapen fragment value', () => {
        for (const frag of [
            '',
            `d=${D}`,
            `k=${KEY}`,
            `d=${D}&k=${KEY}&k=${KEY}`,
            `d=${D}&d=${D}&k=${KEY}`,
            `d=${D}&k=${KEY}&x=1`,
            `d=${D}&k=${KEY}&__proto__=1`,
            `d=${D}&k=${KEY}&constructor=1`,
            `d=${D}&k=${'A'.repeat(42)}`,
            `d=${D}&k=${'A'.repeat(44)}`,
            `d=${D}&k=${'A'.repeat(42)}%3D`,
            `d=${D}%0A&k=${KEY}`,
            `d=a+b&k=${KEY}`,
            `d=&k=${KEY}`,
            `d=${'A'.repeat(8193)}&k=${KEY}`,
            `d=${D}&&k=${KEY}`,
            `=${D}&k=${KEY}`,
            `invite=${INVITE}&agent_wallet=${WALLET}`,
        ]) {
            expect(deepLinkValidator(`https://app.provian.ai/p#${frag}`), frag).toBeNull();
        }
        for (const frag of [
            `invite=${INVITE}`,
            `invite=abc&agent_wallet=${WALLET}`,
            `invite=${INVITE}&agent_wallet=0x123`,
            `invite=${INVITE}&agent_wallet=${WALLET}&agent_wallet=${WALLET}`,
            `invite=${INVITE}&agent_wallet=${WALLET}&d=${D}`,
            `invite=${INVITE}%26x&agent_wallet=${WALLET}`,
            `d=${D}&k=${KEY}`,
        ]) {
            expect(deepLinkValidator(`https://app.provian.ai/link#${frag}`), frag).toBeNull();
        }
    });

    it('a prototype key never reaches params', () => {
        const parsed = deepLinkValidator(`https://app.provian.ai/link#invite=${INVITE}&agent_wallet=${WALLET}`);
        expect(Object.getPrototypeOf(parsed!.params)).toBe(Object.prototype);
        expect(Object.keys(parsed!.params).sort()).toEqual(['agent_wallet', 'invite']);
    });

    it('the provian.ai/p universal link is unchanged and not a web-app link', () => {
        const parsed = deepLinkValidator(`https://provian.ai/p?d=${D}#k=${KEY}`);
        expect(isPromiseImportLink(parsed!)).toBe(true);
        expect(isWebAppLink(parsed!)).toBe(false);
    });
});

describe('provian.ai hands the web app what the phone app would open', () => {
    it('a real shared promise: provian.ai/p → app.provian.ai/p → decrypts to the same promise', async () => {
        const share = await encryptPromisePayload(PAYLOAD);
        const { universalUrl } = buildPromiseShareUrls(share);
        const url = new URL(universalUrl);

        const webApp = webAppPromiseUrl(url.search, url.hash);
        expect(webApp).not.toBeNull();
        // Nothing rides a query string to app.provian.ai.
        expect(webApp!.startsWith('https://app.provian.ai/p#')).toBe(true);
        expect(webApp!.includes('?')).toBe(false);

        const parsed = deepLinkValidator(webApp!);
        expect(parsed).not.toBeNull();
        expect(isPromiseImportLink(parsed!)).toBe(true);
        const k = new URLSearchParams(parsed!.fragment).get('k')!;
        expect(decryptPromisePayload(parsed!.params.d, k)).toEqual(PAYLOAD);
    });

    it('an invitation: provian.ai/invited → app.provian.ai/link → the same invite and wallet', () => {
        const carried = readInviteFromSearch(`?invite=${INVITE}&agent_wallet=${WALLET}`);
        const webApp = webAppInviteUrl(carried);
        expect(webApp).toBe(`https://app.provian.ai/link#invite=${INVITE}&agent_wallet=${WALLET}`);
        const parsed = deepLinkValidator(webApp!);
        expect(parsed!.params).toEqual({ invite: INVITE, agent_wallet: WALLET });
    });

    it('RED: a share link missing its key, or misshapen, gives no web-app link (bare app instead)', () => {
        expect(webAppPromiseUrl(`?d=${D}`, '')).toBeNull();
        expect(webAppPromiseUrl('', `#k=${KEY}`)).toBeNull();
        expect(webAppPromiseUrl(`?d=${D}&d=${D}`, `#k=${KEY}`)).toBeNull();
        expect(webAppPromiseUrl(`?d=${D}`, `#k=${KEY}&k=${KEY}`)).toBeNull();
        expect(webAppPromiseUrl(`?d=<script>`, `#k=${KEY}`)).toBeNull();
        expect(webAppPromiseUrl(`?d=${D}`, '#k=short')).toBeNull();
        expect(webAppPromiseUrl(`?d=${'A'.repeat(8193)}`, `#k=${KEY}`)).toBeNull();
        expect(webAppInviteUrl(readInviteFromSearch('?invite=x&agent_wallet=y'))).toBeNull();
        // Well-formed input gives a link the validator accepts.
        expect(deepLinkValidator(webAppPromiseUrl(`?d=${D}`, `#k=${KEY}`)!)).not.toBeNull();
    });

    it('"Open in app" (provian://) is offered only where the app can be installed', () => {
        expect(canOpenNativeApp('android')).toBe(true);
        expect(canOpenNativeApp('iphone')).toBe(false);
        expect(canOpenNativeApp('ipad')).toBe(false);
        expect(canOpenNativeApp('computer')).toBe(false);
        expect(canOpenNativeApp(null)).toBe(false);
    });
});
