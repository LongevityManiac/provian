// @vitest-environment happy-dom
/**
 * Crossing the desktop width never resets where the person is.
 *
 * The frame used to return a bare fragment below DESKTOP_MIN_WIDTH and a sidebar-and-column View
 * above it. The NavigationContainer sits inside the frame, so resizing a window or turning a tablet
 * across 960 px remounted it and the app fell back to its first screen (mid-restore, mid-Send,
 * mid-onboarding). This mounts the real DesktopShell (and the real desktopLayout) with React DOM,
 * puts a stateful child where the NavigationContainer goes, and crosses the width both ways: the
 * child must be the same instance throughout.
 *
 * RED control (recorded with the fix): the same test against the previous DesktopShell remounts the
 * child at each crossing (3 mounts for 850 → 1100 → 850).
 */
import React, { act } from 'react';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// react-dom ships no type declarations in this repo: the one entry point used here, typed.
type DomRoot = { render(node: React.ReactNode): void; unmount(): void };
const { createRoot } = createRequire(__filename)('react-dom/client') as { createRoot(container: Element): DomRoot };

const PLATFORM = resolve(__dirname, '../..');
let width = 850;
const wallet = { onboardingComplete: true, isAuthenticated: true, userName: '', address: '0xabc' };

type Props = Record<string, unknown> & { children?: React.ReactNode; testID?: string };
const host = (tag: string) => (props: Props) => React.createElement(tag, { 'data-testid': props.testID }, props.children);
const reactNative = {
    Platform: { OS: 'web' },
    useWindowDimensions: () => ({ width, height: 900 }),
    StyleSheet: { create: <T,>(s: T) => s },
    View: host('div'),
    Text: host('span'),
    Image: () => null,
};

function load(file: string, imports: Record<string, unknown>, edit: (src: string) => string = (src) => src): Record<string, unknown> {
    const out = ts.transpileModule(edit(readFileSync(resolve(PLATFORM, file), 'utf8')), {
        compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, esModuleInterop: true, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const mod = { exports: {} as Record<string, unknown> };
    new Function('require', 'module', 'exports', out)((name: string) => {
        if (name in imports) return imports[name];
        if (name.endsWith('.png')) return 1;
        throw new Error(`unexpected import ${name}`);
    }, mod, mod.exports);
    return mod.exports;
}

const layout = load('desktopLayout.ts', { react: React, 'react-native': reactNative });
const shellModule = load('DesktopShell.tsx', {
    react: React,
    'react-native': reactNative,
    '@expo/vector-icons': { Ionicons: () => null },
    'react-i18next': { useTranslation: () => ({ t: (k: string) => k }) },
    '../components/ScreenActions': { ActionPressable: (p: Props) => React.createElement('button', { 'data-testid': p.testID }, typeof p.children === 'function' ? null : p.children) },
    '../components/ProvianIcon': { __esModule: true, default: () => null },
    '../constants/theme': { COLORS: {}, SPACING: {}, BORDER_RADIUS: {} },
    '../store/walletStore': { useWalletStore: (select: (s: typeof wallet) => unknown) => select(wallet) },
    './desktopLayout': layout,
});
const DesktopShell = shellModule.default as React.ComponentType<Props>;
const shellRouteOf = layout.shellRouteOf as (s: unknown) => Record<string, unknown>;

let mounts = 0;
function NavigatorStandIn(): React.ReactElement {
    // Stands where the NavigationContainer goes: its state lives exactly as long as this instance.
    const [instance] = React.useState(() => ++mounts);
    return React.createElement('span', { 'data-testid': 'navigator' }, `instance ${instance}`);
}

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
function show(routeState: unknown): void {
    const route = shellRouteOf(routeState);
    // Both prop shapes, so the previous shell (rootRoute/activeTab) can run this test as its RED control.
    const props = { route, rootRoute: route.root, activeTab: route.tab, openTab: () => undefined, openPage: () => undefined };
    act(() => { root.render(React.createElement(DesktopShell, props, React.createElement(NavigatorStandIn))); });
}
const sidebar = () => container.querySelector('[data-testid="desktop-sidebar"]');
const MAIN_TABS = { index: 0, routes: [{ name: 'MainTabs' }] };

beforeEach(() => {
    mounts = 0;
    width = 850;
    Object.assign(wallet, { onboardingComplete: true, isAuthenticated: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe('crossing the desktop width', () => {
    it('keeps the app mounted, narrow → wide → narrow', () => {
        const restoring = { index: 1, routes: [{ name: 'Onboarding' }, { name: 'RecoveryStart' }] };
        show(restoring);
        width = 1100;
        show(restoring);
        width = 850;
        show(restoring);
        expect(mounts).toBe(1);
        expect(container.querySelector('[data-testid="navigator"]')?.textContent).toBe('instance 1');
    });

    it('keeps the app mounted while the sidebar comes and goes inside an open wallet', () => {
        show(MAIN_TABS);
        expect(sidebar()).toBeNull();
        width = 1440;
        show(MAIN_TABS);
        expect(sidebar()).not.toBeNull();
        width = 700;
        show(MAIN_TABS);
        expect(sidebar()).toBeNull();
        expect(mounts).toBe(1);
    });
});

describe('the sidebar in a wide window', () => {
    beforeEach(() => { width = 1440; });

    it('shows inside an open, unlocked wallet', () => {
        show({ index: 1, routes: [{ name: 'MainTabs' }, { name: 'Send' }] });
        expect(sidebar()).not.toBeNull();
    });

    it('never shows over a required step or before the unlock', () => {
        for (const state of [
            { index: 0, routes: [{ name: 'Consent', params: { review: true } }] },
            { index: 0, routes: [{ name: 'CloudBackupConfirm', params: { requiredBeforeApp: true } }] },
            { index: 1, routes: [{ name: 'CloudBackupConfirm', params: { requiredBeforeApp: true } }, { name: 'PhraseBackup', params: { requiredBeforeApp: true } }] },
            { index: 1, routes: [{ name: 'WalletLock' }, { name: 'RecoveryStart' }] },
            { index: 1, routes: [{ name: 'MainTabs' }, { name: 'RecoveryStart' }] },
        ]) {
            show(state);
            expect(sidebar(), JSON.stringify(state)).toBeNull();
        }
        // Set up but locked: no sidebar even over the app's own screens.
        wallet.isAuthenticated = false;
        show(MAIN_TABS);
        expect(sidebar()).toBeNull();
    });
});

/** The badge store without its "same counts" check: every publish notifies. */
const noisyLayout = load('desktopLayout.ts', { react: React, 'react-native': reactNative }, (src) => {
    const from = 'if (next.home === badges.home && next.commons === badges.commons) return;';
    if (src.split(from).length !== 2) throw new Error('badge anchor moved');
    return src.replace(from, '');
});

describe('the Home and Commons counts', () => {
    const rendersFor = (mod: Record<string, unknown>) => {
        const publish = mod.publishNavBadges as (b: { home: number; commons: number }) => void;
        const useNavBadges = mod.useNavBadges as () => { home: number; commons: number };
        let renders = 0;
        function Badges(): React.ReactElement {
            renders++;
            const { home, commons } = useNavBadges();
            return React.createElement('span', { 'data-testid': 'badges' }, `${home}/${commons}`);
        }
        act(() => publish({ home: 0, commons: 0 }));
        act(() => { root.render(React.createElement(Badges)); });
        return { publish, renders: () => renders, text: () => container.querySelector('[data-testid="badges"]')?.textContent };
    };

    it('a change re-renders what shows them; publishing the same counts again does not', () => {
        const b = rendersFor(layout);
        const before = b.renders();
        act(() => b.publish({ home: 2, commons: 1 }));
        expect(b.text()).toBe('2/1');
        expect(b.renders()).toBe(before + 1);
        act(() => b.publish({ home: 2, commons: 1 }));
        expect(b.renders()).toBe(before + 1);
        act(() => b.publish({ home: 3, commons: 1 }));
        expect(b.text()).toBe('3/1');
        expect(b.renders()).toBe(before + 2);
    });

    it('RED control: without the same-counts check, a repeat publish re-renders', () => {
        const b = rendersFor(noisyLayout);
        const before = b.renders();
        act(() => b.publish({ home: 2, commons: 1 }));
        act(() => b.publish({ home: 2, commons: 1 }));
        expect(b.renders()).toBe(before + 2);
    });
});
