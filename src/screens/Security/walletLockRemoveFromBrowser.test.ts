/**
 * The web lock screen: a browser that no longer holds the wallet, the explicit removal, and the
 * automatic unlock.
 *
 * Clearing a browser's site data used to leave the lock screen asking for a passkey and PIN that
 * could open nothing: an app.provian.ai tab left open saves the app's state (a wallet is here) again
 * after the data is cleared, while the passkey + PIN vault, which seals the seed, stays gone. The
 * lock screen now
 *   (1) goes to the welcome screen when the browser has no vault, erasing nothing (the browser's PEs
 *       and device key stay until the person removes them),
 *   (2) says so, and erases nothing, when the vault record is there but cannot be read,
 *   (3) offers "Remove this wallet from this browser" on the web, behind a confirmation — the only
 *       path that clears the browser,
 *   (4) re-asks for the unlock only when the attempt was refused because the app left the front
 *       during it, and a tap on Unlock drops the automatic unlock still waiting.
 *
 * RN screens cannot be imported under vitest (node_modules ship untranspiled JSX), so this executes
 * the actual TSX with host elements and synchronous hooks.
 *
 * RED controls (in-suite, permanent): the screen with the old automatic wipe restored clears the
 * browser; the screen with the Platform check removed shows the option on the phone; the screen
 * reading AppState after the prompt (the old rule) shows an error for a refusal caused by the
 * background; the screen without the manual-tap cancel leaves the automatic unlock armed.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { watchAttemptForBackground } from './lockAutoUnlock';

const source = readFileSync(resolve(__dirname, 'WalletLockScreen.tsx'), 'utf8');
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
type AlertButton = { text?: string; style?: string; onPress?: () => unknown };
type Presence = 'present' | 'missing' | 'unreadable';

class BiometricSessionRequiredError extends Error {}
class BiometricNotAvailableError extends Error { isEnrolled?: boolean }
class BiometricAuthError extends Error {}
class BiometricRateLimitError extends Error { retryAfterMs = 0 }

function fakeAppState(initial: string) {
    const listeners = new Set<(state: string) => void>();
    const appState = {
        currentState: initial,
        addEventListener(_type: 'change', listener: (state: string) => void) {
            listeners.add(listener);
            return { remove: () => { listeners.delete(listener); } };
        },
    };
    const move = (state: string) => { appState.currentState = state; for (const l of [...listeners]) l(state); };
    return { appState, move };
}

function screen(opts: { os: 'web' | 'ios'; presence: Presence; unlock?: (move: (state: string) => void) => Promise<never> }, code = source) {
    const order: string[] = [];
    const alert = vi.fn();
    const clearLocalWallet = vi.fn(async () => { order.push('clearLocalWallet'); });
    const resetOnboarding = vi.fn(() => { order.push('resetOnboarding'); });
    const reset = vi.fn((_state: unknown) => { order.push('navigate'); });
    const cancels: ReturnType<typeof vi.fn>[] = [];
    const startUnlockWhenInFront = vi.fn(() => { order.push('autoUnlock'); const cancel = vi.fn(); cancels.push(cancel); return cancel; });
    const app = fakeAppState('active');
    const withBiometricAction = vi.fn(async () => {
        order.push('prompt');
        if (opts.unlock) return opts.unlock(app.move);
        throw new BiometricAuthError('cancelled');
    });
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
        useRef: (initial: unknown) => {
            const i = cursor++;
            if (!(i in state)) state[i] = { current: initial };
            return state[i];
        },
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
            AppState: app.appState,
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
        './lockAutoUnlock': { startUnlockWhenInFront, watchAttemptForBackground },
        '../../core/meter/phoneMeterRuntime': { onWalletUnlocked: vi.fn(), probeRelaySessionAtLock: vi.fn() },
        '../../core/wallet/clearLocalWallet': { clearLocalWallet },
        '../../platform/browserHoldsWallet': {
            browserWalletPresence: () => opts.presence,
            // The screen as it was before this fix asked only "is there a readable vault".
            browserHoldsWallet: () => opts.presence === 'present',
        },
        '../../core/security/biometricAction': { withBiometricAction, assertBiometricAction: vi.fn(), BiometricSessionRequiredError },
        '../../core/security/requireBiometric': { requireBiometric: vi.fn(), BiometricNotAvailableError, BiometricAuthError, BiometricRateLimitError },
        '../../core/protocol/homeBalanceVerification': { clearHomeBalanceVerification: vi.fn(), prepareHomeBalanceVerification: vi.fn() },
        '../../core/shared/environment': { isTestnet: () => true },
        '../../i18n/displayCopy': { errorDisplayCopy: (s: string) => s },
    };
    const compiled = ts.transpileModule(code, { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
    const mod = { exports: {} as { default: (p: { navigation: unknown }) => Node } };
    // Every other import is unused by these paths: a stub that names itself if it is ever called.
    const stub = (name: string) => new Proxy({}, { get: (_t, key) => key === '__esModule' ? false : () => { throw new Error(`unexpected call ${name}.${String(key)}`); } });
    new Function('require', 'module', 'exports', compiled)((name: string) => imports[name] ?? stub(name), mod, mod.exports);
    const navigation = { reset, navigate: vi.fn() };
    const render = () => { cursor = 0; const tree = mod.exports.default({ navigation }); rendered = true; return tree; };
    return { render, alert, clearLocalWallet, resetOnboarding, reset, startUnlockWhenInFront, cancels, withBiometricAction, order, app };
}

function walk(node: unknown): unknown[] {
    if (!node || typeof node !== 'object' || !('children' in node)) return [node];
    return [node, ...(node as Node).children.flatMap(walk)];
}
const nodes = (tree: Node) => walk(tree).filter((n): n is Node => !!n && typeof n === 'object' && 'props' in n);
const text = (node: Node) => walk(node).filter((n) => typeof n === 'string').join(' ');
const touchable = (tree: Node, label: string) => nodes(tree).find((n) => n.type === 'Touchable' && text(n) === label);
const removeLink = (tree: Node) => touchable(tree, 'webApp.removeWallet.link');
const unlockButton = (tree: Node) => touchable(tree, 'walletLock.unlockWith');
const settle = () => new Promise((r) => setTimeout(r, 0));

const mutate = (src: string, from: string, to: string, label: string) => {
    expect(src.split(from).length - 1, label).toBe(1);
    return src.replace(from, to);
};
/** The automatic wipe this fix removed: a browser with no vault cleared everything at once. */
const withAutomaticWipe = (src: string) => mutate(src, "if (presence === 'missing') {", "if (presence === 'missing') { void removeFromBrowser(); return;", 'missing-vault anchor');
/** The option shown everywhere, not just on the web. */
const withoutPlatformCheck = (src: string) => mutate(src, "{Platform.OS === 'web' && (", '{true && (', 'platform-check anchor');
/** The old rule: the app state read after the prompt resolved. */
const withStateAfterPrompt = (src: string) => mutate(src, 'err instanceof BiometricSessionRequiredError && attempt.wentBackground()', "err instanceof BiometricSessionRequiredError && AppState.currentState === 'background'", 'refusal anchor');
/** A tap on Unlock that leaves the automatic unlock armed. */
const withoutManualCancel = (src: string) => mutate(src, `    const authenticateNow = () => {
        cancelAutoUnlock();`, `    const authenticateNow = () => {`, 'manual-cancel anchor');

describe('Web lock screen: a browser with no readable vault', () => {
    it('with no vault, goes to the welcome screen and erases nothing, never asking for the unlock', async () => {
        const s = screen({ os: 'web', presence: 'missing' });
        s.render();
        await settle();
        expect(s.startUnlockWhenInFront).not.toHaveBeenCalled();
        expect(s.clearLocalWallet).not.toHaveBeenCalled();
        expect(s.order).toEqual(['resetOnboarding', 'navigate']);
        expect(s.reset).toHaveBeenCalledWith({ index: 0, routes: [{ name: 'Onboarding' }] });
    });

    it('RED control: with the automatic wipe restored, opening the lock screen clears the browser', async () => {
        const s = screen({ os: 'web', presence: 'missing' }, withAutomaticWipe(source));
        s.render();
        await settle();
        expect(s.clearLocalWallet).toHaveBeenCalledTimes(1);
    });

    it('with a vault it cannot read, says so, erases nothing and offers only the confirmed removal', async () => {
        const s = screen({ os: 'web', presence: 'unreadable' });
        s.render();
        await settle();
        const tree = s.render();
        expect(s.startUnlockWhenInFront).not.toHaveBeenCalled();
        expect(s.clearLocalWallet).not.toHaveBeenCalled();
        expect(s.reset).not.toHaveBeenCalled();
        expect(text(tree)).toContain('webApp.removeWallet.unreadable');
        expect(unlockButton(tree)).toBeUndefined();
        expect(removeLink(tree)).toBeDefined();
    });

    it('a browser that holds its wallet asks for the unlock and clears nothing', async () => {
        const s = screen({ os: 'web', presence: 'present' });
        s.render();
        await settle();
        expect(s.startUnlockWhenInFront).toHaveBeenCalledTimes(1);
        expect(s.clearLocalWallet).not.toHaveBeenCalled();
    });
});

describe('Web lock screen: "Remove this wallet from this browser"', () => {
    it('is offered on the web and removes the browser copy only after the confirmation', async () => {
        const s = screen({ os: 'web', presence: 'present' });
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
        const s = screen({ os: 'ios', presence: 'present' });
        expect(removeLink(s.render())).toBeUndefined();
    });

    it('RED control: without the platform check, the phone would offer it', () => {
        const s = screen({ os: 'ios', presence: 'present' }, withoutPlatformCheck(source));
        expect(removeLink(s.render())).toBeDefined();
    });

    it('a failed removal says so and leaves the screen usable', async () => {
        const s = screen({ os: 'web', presence: 'present' });
        s.clearLocalWallet.mockRejectedValueOnce(new Error('storage blocked'));
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        (removeLink(s.render())!.props.onPress as () => void)();
        await (s.alert.mock.calls[0][2] as AlertButton[])[1].onPress!();
        await settle();
        expect(s.reset).not.toHaveBeenCalled();
        expect(s.alert.mock.calls[1].slice(0, 2)).toEqual(['webApp.removeWallet.failedTitle', 'webApp.removeWallet.failedBody']);
    });
});

describe('Lock screen: when the unlock asks again by itself', () => {
    /** The prompt is refused because the app went to the background during it, then came back. */
    const refusedByBackground = async (move: (state: string) => void): Promise<never> => {
        move('background');
        move('active');
        throw new BiometricSessionRequiredError('not in front');
    };
    /** Refused for a reason that has nothing to do with the app leaving the front. */
    const refusedInFront = async (): Promise<never> => { throw new BiometricSessionRequiredError('expired'); };

    const tapUnlock = async (s: ReturnType<typeof screen>) => {
        (unlockButton(s.render())!.props.onPress as () => void)();
        await settle();
    };

    it('a refusal caused by the app leaving the front during the prompt shows no error and asks again', async () => {
        const s = screen({ os: 'ios', presence: 'present', unlock: refusedByBackground });
        await tapUnlock(s);
        expect(s.startUnlockWhenInFront).toHaveBeenCalledTimes(2);
        expect(text(s.render())).not.toContain('walletLock.errorGeneric');
    });

    it('RED control: reading the app state after the prompt (already active again) shows an error instead', async () => {
        const s = screen({ os: 'ios', presence: 'present', unlock: refusedByBackground }, withStateAfterPrompt(source));
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await tapUnlock(s);
        expect(s.startUnlockWhenInFront).toHaveBeenCalledTimes(1);
        expect(text(s.render())).toContain('walletLock.errorGeneric');
    });

    it('a refusal while the app stayed in front is an error and is not asked again by itself', async () => {
        const s = screen({ os: 'ios', presence: 'present', unlock: refusedInFront });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await tapUnlock(s);
        expect(s.startUnlockWhenInFront).toHaveBeenCalledTimes(1);
        expect(text(s.render())).toContain('walletLock.errorGeneric');
    });

    it('a tap on Unlock drops the automatic unlock still waiting, so a cancelled prompt is not asked again', async () => {
        const s = screen({ os: 'ios', presence: 'present' });
        await tapUnlock(s);
        expect(s.withBiometricAction).toHaveBeenCalledTimes(1);
        expect(s.cancels[0]).toHaveBeenCalled();
        expect(s.startUnlockWhenInFront).toHaveBeenCalledTimes(1);
    });

    it('RED control: without the cancel, the automatic unlock stays armed after the manual attempt', async () => {
        const s = screen({ os: 'ios', presence: 'present' }, withoutManualCancel(source));
        await tapUnlock(s);
        expect(s.cancels[0]).not.toHaveBeenCalled();
    });
});
