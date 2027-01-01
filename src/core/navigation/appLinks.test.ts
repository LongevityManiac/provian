/** The phone apps open exactly two links of app.provian.ai. Everything else there stays in the browser. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deepLinkValidator } from './deepLinkValidator';

const read = (path: string): string => readFileSync(resolve(__dirname, '../../..', path), 'utf8');
const json = <T>(path: string): T => JSON.parse(read(path)) as T;
const PATHS = ['/receipt-request', '/agent-halt'];
const HOST = 'app.provian.ai';

interface Filter { readonly autoVerify?: boolean; readonly data: readonly { readonly scheme: string; readonly host: string; readonly path: string }[] }
const { expo } = json<{ expo: { ios: { associatedDomains: string[] }; android: { intentFilters: Filter[] } } }>('app.json');
interface Aasa { readonly applinks: { readonly details: readonly { readonly appID: string; readonly paths: readonly string[] }[] } }
const aasa = (at: string): Aasa => json(`${at}/.well-known/apple-app-site-association`);
interface Statement { readonly relation: readonly string[]; readonly target: { readonly package_name: string; readonly sha256_cert_fingerprints: readonly string[] } }
const assetlinks = (at: string): Statement[] => json(`${at}/.well-known/assetlinks.json`);

describe('app links on app.provian.ai', () => {
    it('RED: Apple\'s file names these two paths and nothing else, for the same app as provian.ai\'s', () => {
        expect(aasa('public')).toEqual({ applinks: { apps: [], details: [{ appID: aasa('provian-website/public').applinks.details[0].appID, paths: PATHS }] } });
    });

    it('RED: Android opens links for the same signed app, and gets no sign-in details', () => {
        const [site] = assetlinks('provian-website/public');
        expect(assetlinks('public')).toEqual([{ ...site, relation: ['delegate_permission/common.handle_all_urls'] }]);
    });

    it('RED: the iPhone app asks for the host in both places a build reads', () => {
        const entitled = Array.from(read('ios/Provian/Provian.entitlements').matchAll(/<string>((?:applinks|webcredentials):[^<]+)<\/string>/g), (m) => m[1]);
        expect(entitled).toEqual(['applinks:provian.ai', `applinks:${HOST}`, 'webcredentials:provian.ai']);
        expect(expo.ios.associatedDomains).toEqual(entitled);
    });

    it('RED: the Android app takes the two paths in a filter of their own, in both places a build reads', () => {
        const configured = expo.android.intentFilters.filter((f) => f.data.some((d) => d.host === HOST));
        expect(configured).toHaveLength(1);
        expect(configured[0]).toMatchObject({ autoVerify: true, data: PATHS.map((path) => ({ scheme: 'https', host: HOST, path })) });
        const filters = read('android/app/src/main/AndroidManifest.xml').split('<intent-filter').slice(1).map((f) => f.slice(0, f.indexOf('</intent-filter>')));
        const mine = filters.filter((f) => f.includes(`"${HOST}"`));
        expect(mine).toHaveLength(1);
        expect(mine[0]).toMatch(/^ android:autoVerify="true">/);
        expect(Array.from(mine[0].matchAll(/<data ([^>]*)\/>/g), (m) => m[1])).toEqual(PATHS.map((path) => `android:scheme="https" android:host="${HOST}" android:path="${path}"`));
        // One filter takes every path on every host it names, so the site's filter holds neither.
        for (const f of filters.filter((other) => !mine.includes(other))) for (const path of PATHS) expect(f).not.toContain(path);
    });

    it('the app reads both links, and the browser\'s own links are not among them', () => {
        expect(deepLinkValidator(`https://${HOST}/receipt-request#r=abc`)).toMatchObject({ pathname: PATHS[0], params: { r: 'abc' } });
        expect(deepLinkValidator(`https://${HOST}/agent-halt#a=atlas.provian.ai`)).toMatchObject({ pathname: PATHS[1], params: { a: 'atlas.provian.ai' } });
        for (const own of ['/p', '/link', '/present', '/pair/scan']) expect(PATHS).not.toContain(own);
    });

    it('RED: the server sends both files as JSON, and a missing one is a 404 and not the app\'s page', () => {
        const nginx = read('web-app/nginx.conf');
        const block = /location \^~ \/\.well-known\/ \{([^}]*)\}/.exec(nginx)?.[1] ?? '';
        expect(block).toMatch(/default_type application\/json;/);
        expect(block).toMatch(/try_files \$uri =404;/);
        expect(read('web-app/Dockerfile')).toMatch(/RUN test -s \S+apple-app-site-association && test -s \S+assetlinks\.json/);
    });
});
