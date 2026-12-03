/**
 * Android enforces the Chat camera/microphone rule natively: the patched react-native-webview
 * grants RESOURCE_AUDIO_CAPTURE / RESOURCE_VIDEO_CAPTURE only to an origin the screen allows, only
 * for a resource the person said yes to, and denies everything else. These checks bind the patch
 * file, the postinstall that applies it, and the screen that feeds it. Each checker is shown
 * reporting a violation (RED) on a deliberately broken copy of the real file.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { mediaCaptureOriginsFor, grantedMediaResources } from './chatOrigins';
import { PROVIDER_CATALOG, ENABLED_PROVIDERS } from '../../core/capture/catalog';
import { getProvider } from '../../core/capture/ProviderCatalog';

const ROOT = resolve(__dirname, '../../..');
const PATCHES = resolve(ROOT, 'patches');
const patchName = readdirSync(PATCHES).find((f) => /^react-native-webview\+[\d.]+\.patch$/.test(f));
const patch = patchName ? readFileSync(resolve(PATCHES, patchName), 'utf8') : '';
const screen = readFileSync(resolve(__dirname, 'ChatWebViewScreen.tsx'), 'utf8');
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
    dependencies: Record<string, string>;
};

/** What the native patch must say. Returns one line per missing piece. */
export function patchProblems(text: string): string[] {
    const added = text.split('\n').filter((l) => l.startsWith('+')).join('\n');
    const required: Array<[string, RegExp]> = [
        ['origin from the request', /mediaCaptureOrigin\(request\.getOrigin\(\)\)/],
        ['origin checked against the allowlist', /isMediaCaptureOriginAllowed\(requestOrigin\)/],
        ['microphone needs an allowed origin and a yes', /RESOURCE_AUDIO_CAPTURE[\s\S]{0,80}\n\+\s+if \(!originAllowed \|\| !mWebView\.isMediaCaptureResourceGranted\(MEDIA_CAPTURE_MICROPHONE\)\) continue;/],
        ['camera needs an allowed origin and a yes', /RESOURCE_VIDEO_CAPTURE[\s\S]{0,80}\n\+\s+if \(!originAllowed \|\| !mWebView\.isMediaCaptureResourceGranted\(MEDIA_CAPTURE_CAMERA\)\) continue;/],
        ['deny when nothing is granted', /if \(grantedPermissions\.isEmpty\(\)\) \{\n\+\s+request\.deny\(\);/],
        ['deny after the Android prompt when nothing is granted', /if \(grantedPermissions\.isEmpty\(\)\) \{\n\+\s+permissionRequest\.deny\(\);/],
        ['allowlist starts empty', /mediaCaptureAllowedOrigins = new ArrayList<>\(\);/],
        ['grants start empty', /mediaCaptureGrantedResources = new HashSet<>\(\);/],
        ['exact origin match', /mediaCaptureAllowedOrigins\.contains\(origin\.toLowerCase\(Locale\.ROOT\)\)/],
        ['new-arch prop: origins', /\+\s+@ReactProp\(name = "mediaCaptureAllowedOrigins"\)[\s\S]*\+\s+@ReactProp\(name = "mediaCaptureAllowedOrigins"\)/],
        ['prop: granted resources', /\+\s+@ReactProp\(name = "mediaCaptureGrantedResources"\)[\s\S]*\+\s+@ReactProp\(name = "mediaCaptureGrantedResources"\)/],
        ['codegen spec carries both props', /\+\s+mediaCaptureAllowedOrigins\?: ReadonlyArray<string>;[\s\S]*\+\s+mediaCaptureGrantedResources\?: ReadonlyArray<string>;/],
    ];
    const problems = required.filter(([, re]) => !re.test(text)).map(([name]) => name);
    if (/^\+.*\brequest\.grant\(grantedPermissions/m.test(added) && !/request\.deny\(\)/.test(added)) problems.push('grants without a deny branch');
    return problems;
}

/** What the screen must pass the WebView. */
export function screenProblems(src: string): string[] {
    const problems: string[] = [];
    if (!src.includes('mediaCaptureAllowedOrigins={mediaOrigins}')) problems.push('allowlist not passed');
    if (!src.includes('mediaCaptureGrantedResources={mediaGrants}')) problems.push('grants not passed');
    if (!src.includes('mediaCaptureOriginsFor(entry)')) problems.push('allowlist not from the chat\'s provider');
    if (!src.includes('setMediaGrants(grantedMediaResources(granted));')) problems.push('a yes never reaches the WebView');
    return problems;
}

describe('Android Chat camera/microphone: native enforcement', () => {
    it('the patch exists, matches the installed version, and denies by default', () => {
        expect(patchName).toBeDefined();
        const installed = JSON.parse(readFileSync(resolve(ROOT, 'node_modules/react-native-webview/package.json'), 'utf8')) as { version: string };
        expect(patchName).toBe(`react-native-webview+${installed.version}.patch`);
        expect(pkg.dependencies['react-native-webview']).toBe(installed.version);
        expect(patchProblems(patch)).toEqual([]);
    });

    it('RED: a patch without the deny-by-default branch is caught', () => {
        const noDeny = patch
            .replace(/if \(grantedPermissions\.isEmpty\(\)\) \{\n\+\s+request\.deny\(\);/, 'if (false) {\n+                request.grant(null);');
        expect(patchProblems(noDeny)).toContain('deny when nothing is granted');
        const noOriginCheck = patch.replace(/!originAllowed \|\| /g, '');
        expect(patchProblems(noOriginCheck)).toEqual(expect.arrayContaining([
            'microphone needs an allowed origin and a yes',
            'camera needs an allowed origin and a yes',
        ]));
        expect(patchProblems('')).toHaveLength(12);
    });

    it('npm install applies it (postinstall), and the build script applies it before Gradle', () => {
        expect(pkg.scripts.postinstall).toBe('patch-package --error-on-fail');
        expect(pkg.devDependencies['patch-package']).toMatch(/^\d+\.\d+\.\d+$/);
        const build = readFileSync(resolve(ROOT, 'scripts/build-android-release.sh'), 'utf8');
        expect(build).toContain('patch-package --error-on-fail');
        expect(build.indexOf('patch-package --error-on-fail')).toBeLessThan(build.indexOf('./gradlew'));
    });

    it('the screen passes the allowlist and the person\'s grants', () => {
        expect(screenProblems(screen)).toEqual([]);
    });

    it('RED: a screen that drops the allowlist or the grants is caught', () => {
        expect(screenProblems(screen.replace('mediaCaptureAllowedOrigins={mediaOrigins}', ''))).toEqual(['allowlist not passed']);
        expect(screenProblems(screen.replace('mediaCaptureGrantedResources={mediaGrants}', ''))).toEqual(['grants not passed']);
    });

    it('the allowlist is the chat\'s own provider hosts, https only', () => {
        const claude = getProvider('claude', PROVIDER_CATALOG)!;
        expect(mediaCaptureOriginsFor(claude)).toEqual(['https://claude.ai', 'https://www.claude.ai']);
        for (const id of ENABLED_PROVIDERS) {
            const origins = mediaCaptureOriginsFor(getProvider(id, PROVIDER_CATALOG)!);
            expect(origins.length, id).toBeGreaterThan(0);
            for (const o of origins) expect(o, id).toMatch(/^https:\/\/[a-z0-9.-]+$/);
            expect(origins).not.toContain('https://accounts.google.com');
        }
        expect(grantedMediaResources({ microphone: false, camera: false })).toEqual([]);
        expect(grantedMediaResources({ microphone: true, camera: false })).toEqual(['microphone']);
        expect(grantedMediaResources({ microphone: true, camera: true })).toEqual(['microphone', 'camera']);
    });
});
