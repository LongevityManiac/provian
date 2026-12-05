/**
 * The web lock screen and a browser that no longer holds the wallet.
 *
 * Clearing a browser's site data used to leave the lock screen asking for a passkey and PIN that
 * could open nothing: an app.provian.ai tab left open saves the app's state (a wallet is here) again
 * after the data is cleared, while the passkey + PIN vault, which seals the seed, stays gone. The
 * lock screen now (1) clears what is left and goes to Onboarding when the browser has no vault, and
 * (2) offers "Remove this wallet from this browser" on the web, behind a confirmation.
 *
 * RN screens cannot be imported under vitest (node_modules ship untranspiled JSX), so this executes
 * the actual TSX with host elements and synchronous hooks (the deleteAllDataCloudChoice harness).
 *
 * RED controls (in-suite, permanent): the screen with the vault check removed asks for the unlock and
 * clears nothing; the screen with the Platform check removed shows the option on the phone.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const source = readFileSync(resolve(__dirname, 'WalletLockScreen.tsx'), 'utf8');
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
type AlertButton = { text?: string; style?: string; onPress?: () => unknown };

function screen(opts: { os: 'web' | 'ios'; holdsWallet: boolean }, code = source) {
    const order: string[] = [];
    const alert = vi.fn();
    const clearLocalWallet = vi.fn(async () => { order.push('clearLocalWallet'); });
    const resetOnboarding = vi.fn(() => { order.push('resetOnboarding'); });
    const reset = vi.fn((_state: unknown) => { order.push('navigate'); });
    const startUnlockWhenInFront = vi.fn(() => { order.push('autoUnlock'); return () => undefined; });
    const state: unknown[] = [];
    let cursor = 0;
    const react = {
        createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node =>
            ({ type, props: props ?? {}, children: children.flat(Infinity) }),
        useState: (initial: unknown) => {
            const i = cursor++;
            if (!(i in state)) state[i] = initial;
            return [state[i], (value: unknown) => { state[i] = value; }];
        },
        useRef: (initial: unknown) => ({ current: initial }),
        // Effects run once, on the first render, in order.
        useEffect: (fn: () => unknown) => { if (!rendered) fn(); },
    };
    let rendered = false;
    const walletState = { address: '0xabc', resetOnboarding };
    const useWalletStore = Object.assign(() => ({ setAuthenticated: vi.fn(), userName: '' }), { getState: () => walletState });
    const native = Object.fromEntries(['View', 'Text', 'Image', 'ActivityIndicator'].map((k) => [k, k]));
    const imports: Record<string, unknown> = {
        '../../components/ScreenActions': { ActionTouchable: 'Touchable' },
        react,
        'react-native': {
            ...native,
            StyleSheet: { create: (s: unknown) => s, absoluteFill: {} },
            AppState: { currentState: 'active' },
            Alert: { alert },
            Platform: { OS: opts.os },
        },
        'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
        'expo-linear-gradient': { LinearGradient: 'LinearGradient' },
        '@expo/vector-icons': { Ionicons: 'Ionicons' },
        'expo-device': { isDevice: true },
        'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
        '../../constants/theme': { COLORS: {}, SPACING: {}, BORDER_RADIUS: {}, GRADIENTS: {} },
        '../../store/walletStore': { useWalletStore },
        '../../core/security/biometricLabel': { useBiometricLabel: () => ({ label: 'Face ID' }) },
        './lockAutoUnlock': { startUnlockWhenInFront },
        '../../core/meter/phoneMeterRuntime': { onWalletUnlocked: vi.fn(), probeRelaySessionAtLock: vi.fn() },
        '../../core/wallet/clearLocalWallet': { clearLocalWallet },
        '../../platform/browserHoldsWallet': { browserHoldsWallet: () => opts.holdsWallet },
    };
    const compiled = ts.transpileModule(code, { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
    const mod = { exports: {} as { default: (p: { navigation: unknown }) => Node } };
    // Every other import is unused by these paths: a stub that names itself if it is ever called.
    const stub = (name: string) => new Proxy({}, { get: (_t, key) => key === '__esModule' ? false : () => { throw new Error(`unexpected call ${name}.${String(key)}`); } });
    new Function('require', 'module', 'exports', compiled)((name: string) => imports[name] ?? stub(name), mod, mod.exports);
    const navigation = { reset, navigate: vi.fn() };
    const render = () => { cursor = 0; const tree = mod.exports.default({ navigation }); rendered = true; return tree; };
    return { render, alert, clearLocalWallet, resetOnboarding, reset, startUnlockWhenInFront, order };
}

function walk(node: unknown): unknown[] {
    if (!node || typeof node !== 'object' || !('children' in node)) return [node];
    return [node, ...(node as Node).children.flatMap(walk)];
}
const nodes = (tree: Node) => walk(tree).filter((n): n is Node => !!n && typeof n === 'object' && 'props' in n);
const text = (node: Node) => walk(node).filter((n) => typeof n === 'string').join(' ');
const removeLink = (tree: Node) => nodes(tree).find((n) => n.type === 'Touchable' && text(n) === 'webApp.removeWallet.link');
const settle = () => new Promise((r) => setTimeout(r, 0));

/** The screen as it was before: no vault check on mount. */
const withoutVaultCheck = (src: string) => {
    const from = 'if (!browserHoldsWallet()) {';
    expect(src.split(from).length - 1, 'vault-check anchor').toBe(1);
    return src.replace(from, 'if (false) {');
};
/** The option shown everywhere, not just on the web. */
const withoutPlatformCheck = (src: string) => {
    const from = "{Platform.OS === 'web' && (";
    expect(src.split(from).length - 1, 'platform-check anchor').toBe(1);
    return src.replace(from, '{true && (');
};

describe('Web lock screen: a browser with no vault', () => {
    it('clears what is left and goes to Onboarding, never asking for the unlock', async () => {
        const s = screen({ os: 'web', holdsWallet: false });
        s.render();
        await settle();
        expect(s.startUnlockWhenInFront).not.toHaveBeenCalled();
        expect(s.order).toEqual(['clearLocalWallet', 'resetOnboarding', 'navigate']);
        expect(s.reset).toHaveBeenCalledWith({ index: 0, routes: [{ name: 'Onboarding' }] });
    });

    it('a browser that holds its wallet asks for the unlock and clears nothing', async () => {
        const s = screen({ os: 'web', holdsWallet: true });
        s.render();
        await settle();
        expect(s.startUnlockWhenInFront).toHaveBeenCalledTimes(1);
        expect(s.clearLocalWallet).not.toHaveBeenCalled();
    });

    it('RED control: without the vault check, the lock screen asks for an unlock that can open nothing', async () => {
        const s = screen({ os: 'web', holdsWallet: false }, withoutVaultCheck(source));
        s.render();
        await settle();
        expect(s.startUnlockWhenInFront).toHaveBeenCalledTimes(1);
        expect(s.clearLocalWallet).not.toHaveBeenCalled();
    });
});

describe('Web lock screen: "Remove this wallet from this browser"', () => {
    it('is offered on the web and removes the browser copy only after the confirmation', async () => {
        const s = screen({ os: 'web', holdsWallet: true });
        const link = removeLink(s.render());
        expect(link, 'the remove option').toBeDefined();
        (link!.props.onPress as () => void)();
        expect(s.clearLocalWallet).not.toHaveBeenCalled();
        const [title, body, buttons] = s.alert.mock.calls[0] as [string, string, AlertButton[]];
        expect([title, body]).toEqual(['webApp.removeWallet.title', 'webApp.removeWallet.body']);
        expect(buttons.map((b) => b.style)).toEqual(['cancel', 'destructive']);
        buttons[0].onPress?.();
        await settle();
        expect(s.clearLocalWallet).not.toHaveBeenCalled();
        buttons[1].onPress!();
        await settle();
        expect(s.order.filter((step) => step !== 'autoUnlock')).toEqual(['clearLocalWallet', 'resetOnboarding', 'navigate']);
    });

    it('is not offered on the phone', () => {
        const s = screen({ os: 'ios', holdsWallet: true });
        expect(removeLink(s.render())).toBeUndefined();
    });

    it('RED control: without the platform check, the phone would offer it', () => {
        const s = screen({ os: 'ios', holdsWallet: true }, withoutPlatformCheck(source));
        expect(removeLink(s.render())).toBeDefined();
    });

    it('a failed removal says so and leaves the screen usable', async () => {
        const s = screen({ os: 'web', holdsWallet: true });
        s.clearLocalWallet.mockRejectedValueOnce(new Error('storage blocked'));
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        (removeLink(s.render())!.props.onPress as () => void)();
        await (s.alert.mock.calls[0][2] as AlertButton[])[1].onPress!();
        await settle();
        expect(s.reset).not.toHaveBeenCalled();
        expect(s.alert.mock.calls[1].slice(0, 2)).toEqual(['webApp.removeWallet.failedTitle', 'webApp.removeWallet.failedBody']);
    });
});
