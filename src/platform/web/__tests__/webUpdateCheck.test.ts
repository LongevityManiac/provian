import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { bundledWebCommit, reloadIfNewerWebBuild, servedWebCommit, WEB_UPDATE_RELOADED_KEY } from '../webUpdateCheck';
import { HOME_SCREEN_HINT_HIDDEN_KEY, homeScreenHintHidden, rememberHomeScreenHintHidden } from '../webDeviceChoices';

const A = 'a'.repeat(40), B = 'b'.repeat(40);
function session(): Pick<Storage, 'getItem' | 'setItem'> & { map: Map<string, string> } {
    const map = new Map<string, string>();
    return { map, getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } };
}

describe('the web app reloads when a newer build is live', () => {
    it('reads only a web build stamp', () => {
        expect(bundledWebCommit(`web:${A}`)).toBe(A);
        expect(bundledWebCommit(`ios:${A}`)).toBeNull();
        expect(bundledWebCommit(undefined)).toBeNull();
    });

    it('reloads once when the served build differs (the open tab of 2026-12-08)', async () => {
        const reload = vi.fn(), s = session();
        await expect(reloadIfNewerWebBuild({ bundled: A, served: async () => B, session: s, reload })).resolves.toBe(true);
        expect(reload).toHaveBeenCalledOnce();
        expect(s.map.get(WEB_UPDATE_RELOADED_KEY)).toBe(B);
        // The same served build again (a stale cache handed back the old code): no loop.
        await expect(reloadIfNewerWebBuild({ bundled: A, served: async () => B, session: s, reload })).resolves.toBe(false);
        expect(reload).toHaveBeenCalledOnce();
    });

    it('never reloads for the same build, an unreadable answer, an unstamped build or missing session storage', async () => {
        const reload = vi.fn();
        expect(await reloadIfNewerWebBuild({ bundled: A, served: async () => A, session: session(), reload })).toBe(false);
        expect(await reloadIfNewerWebBuild({ bundled: A, served: async () => null, session: session(), reload })).toBe(false);
        expect(await reloadIfNewerWebBuild({ bundled: null, served: async () => B, session: session(), reload })).toBe(false);
        const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => undefined };
        expect(await reloadIfNewerWebBuild({ bundled: A, served: async () => B, session: broken, reload })).toBe(false);
        expect(reload).not.toHaveBeenCalled();
    });

    it('reads the served commit from version.json, refusing anything else', async () => {
        const ok = (body: unknown, status = 200) => (async () => ({ ok: status === 200, json: async () => body })) as unknown as typeof fetch;
        expect(await servedWebCommit(ok({ commit: B }))).toBe(B);
        expect(await servedWebCommit(ok({ commit: 'main' }))).toBeNull();
        expect(await servedWebCommit(ok({ commit: B }, 404))).toBeNull();
        expect(await servedWebCommit((async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBeNull();
    });

    it('the lock screen runs the check on the web only', () => {
        const lock = readFileSync(resolve(__dirname, '../../../screens/Security/WalletLockScreen.tsx'), 'utf8');
        expect(lock).toMatch(/if \(Platform\.OS !== 'web'\) return;\s*void import\('\.\.\/\.\.\/platform\/web\/webUpdateCheck'\)\.then\(m => m\.reloadIfNewerWebBuildNow\(\)\)/);
    });
});

describe('closing the Home Screen line keeps it closed', () => {
    it('remembers the close in this browser, and storage errors just show the line', () => {
        const s = session();
        expect(homeScreenHintHidden(s)).toBe(false);
        rememberHomeScreenHintHidden(s);
        expect(s.map.get(HOME_SCREEN_HINT_HIDDEN_KEY)).toBe('1');
        expect(homeScreenHintHidden(s)).toBe(true);
        expect(homeScreenHintHidden({ getItem: () => { throw new Error('blocked'); } })).toBe(false);
        expect(() => rememberHomeScreenHintHidden({ setItem: () => { throw new Error('full'); } })).not.toThrow();
        expect(homeScreenHintHidden(null)).toBe(false);
    });

    it('the line reads the remembered close and the close control saves it', () => {
        const hint = readFileSync(resolve(__dirname, '../../WebHomeScreenHint.web.tsx'), 'utf8');
        expect(hint).toContain('useState(() => homeScreenHintHidden(browserStorage()))');
        expect(hint).toMatch(/onPress=\{\(\) => \{ rememberHomeScreenHintHidden\(browserStorage\(\)\); setHidden\(true\); \}\}/);
    });
});
