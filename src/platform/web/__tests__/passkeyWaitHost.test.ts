/**
 * PasskeyWaitHost, the notice shown while a passkey request waits on the browser. Runs the real
 * PasskeyWaitHost.tsx (compiled with host elements and hooks that re-render on state changes) over
 * the real passkey request tracker and a browser that never answers:
 *  - nothing shows while there is no request, or before the request has waited 10 seconds;
 *  - after that the notice shows, without claiming that no passkey window appeared (a slow window
 *    that is open must not be told it is absent);
 *  - its Cancel ends the request as cancelled, and the notice goes away.
 *
 * RED controls, recorded by hand 2026-12-05: with PASSKEY_WAIT_NOTICE_MS set to 0 in the host, "before
 * 10 seconds" fails; with the host's Cancel onPress removed, "Cancel ends the request" fails; with the
 * earlier English body ("hasn't shown a passkey window yet"), the copy case fails.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import * as passkey from '../passkey';
import en from '../../../i18n/locales/en.json';

const source = readFileSync(resolve(__dirname, '../PasskeyWaitHost.tsx'), 'utf8');
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function host() {
    const state: unknown[] = [];
    const cleanups: Array<() => void> = [];
    let cursor = 0;
    let effectsRan = new Set<number>();
    const deps: unknown[][] = [];
    const react = {
        createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
        useState: (initial: unknown) => {
            const i = cursor++;
            if (!(i in state)) state[i] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
            return [state[i], (v: unknown) => { state[i] = typeof v === 'function' ? (v as (p: unknown) => unknown)(state[i]) : v; }];
        },
        // Effects re-run when their dependencies change, as React does.
        useEffect: (fn: () => (() => void) | undefined, d: unknown[]) => {
            const i = cursor++;
            const prev = deps[i];
            if (effectsRan.has(i) && prev && d && prev.every((v, k) => Object.is(v, d[k]))) return;
            effectsRan.add(i);
            deps[i] = d;
            const cleanup = fn();
            if (typeof cleanup === 'function') cleanups.push(cleanup);
        },
    };
    const imports: Record<string, unknown> = {
        react: { __esModule: true, default: react, ...react },
        'react-native': { Modal: 'Modal', View: 'View', Text: 'Text', StyleSheet: { create: (s: unknown) => s } },
        '@expo/vector-icons': { Ionicons: 'Ionicons' },
        'react-i18next': { useTranslation: () => ({ t: (k: string) => k }) },
        '../../components/ScreenActions': { ActionTouchable: 'Touchable' },
        '../../constants/theme': { BORDER_RADIUS: {}, COLORS: {}, SPACING: {} },
        './passkey': passkey,
    };
    const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
    const mod = { exports: {} as { default: () => Node | null } };
    new Function('require', 'module', 'exports', compiled)((name: string) => imports[name], mod, mod.exports);
    const render = () => { cursor = 0; return mod.exports.default(); };
    return { render, unmount: () => { for (const c of cleanups.splice(0)) c(); effectsRan = new Set(); } };
}

function silentBrowser(): void {
    const PublicKeyCredential = function PublicKeyCredential() { /* constructor shape */ };
    vi.stubGlobal('window', { PublicKeyCredential, location: { hostname: 'app.provian.ai' } });
    vi.stubGlobal('PublicKeyCredential', PublicKeyCredential);
    vi.stubGlobal('navigator', { credentials: { create: () => new Promise(() => undefined), get: () => new Promise(() => undefined) } });
}

const walk = (n: unknown): Node[] => (n && typeof n === 'object' && 'props' in n ? [n as Node, ...(n as Node).children.flatMap(walk)] : []);

afterEach(() => { passkey.cancelPasskeyRequest(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('the passkey wait notice', () => {
    it('shows nothing without a request, or before the request has waited 10 seconds; then shows the notice', async () => {
        vi.useFakeTimers();
        silentBrowser();
        const h = host();
        expect(h.render()).toBeNull();
        const attempt = passkey.getPasskey({}).catch((e: unknown) => e);
        expect(h.render()).toBeNull();
        await vi.advanceTimersByTimeAsync(9_000);
        expect(h.render()).toBeNull();
        await vi.advanceTimersByTimeAsync(1_500);
        const shown = h.render();
        expect(shown).not.toBeNull();
        expect(walk(shown).some((n) => n.props.testID === 'passkey-wait-notice')).toBe(true);
        passkey.cancelPasskeyRequest();
        await attempt;
        h.unmount();
    });

    it('Cancel ends the request as cancelled, and the notice goes away', async () => {
        vi.useFakeTimers();
        silentBrowser();
        const h = host();
        h.render();
        const attempt = passkey.getPasskey({}).catch((e: unknown) => e);
        h.render(); // React re-renders on the state change the request makes
        await vi.advanceTimersByTimeAsync(11_000);
        const cancel = walk(h.render()).find((n) => n.props.testID === 'passkey-wait-cancel');
        expect(cancel).toBeDefined();
        (cancel!.props.onPress as () => void)();
        expect(await attempt).toBeInstanceOf(passkey.PasskeyCancelledError);
        expect(h.render()).toBeNull();
        h.unmount();
    });

    it('never tells a person whose passkey window is open that none appeared', () => {
        const body = (en as { webApp: { passkeyWait: { body: string } } }).webApp.passkeyWait.body;
        expect(body).not.toMatch(/hasn't shown|has not shown|no passkey window/i);
        expect(body).toMatch(/If a passkey window is open/);
    });
});
