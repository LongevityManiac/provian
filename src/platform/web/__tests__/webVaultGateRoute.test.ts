/**
 * The web vault gate in front of the create and restore screens: when "Use the Provian passkey I
 * already have" finds a wallet that passkey backs up, the person is taken to that wallet's restore
 * (restored from the passkey backup), never on into the create screen that would make a new wallet.
 * Runs the real withWebVault.web.tsx, compiled with host elements.
 *
 * RED control, recorded by hand 2026-12-05 against `git show HEAD:src/platform/withWebVault.web.tsx`:
 * the first case fails (HEAD's gate only marks itself ready, so the create screen runs and makes a
 * second wallet).
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const source = readFileSync(resolve(__dirname, '../../withWebVault.web.tsx'), 'utf8');
type Node = { type: unknown; props: Record<string, unknown> };

function gate(params?: Record<string, unknown>) {
    const state: unknown[] = [];
    let cursor = 0;
    const react = {
        createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: { ...(props ?? {}), children } }),
        useState: (initial: unknown) => {
            const i = cursor++;
            if (!(i in state)) state[i] = initial;
            return [state[i], (v: unknown) => { state[i] = v; }];
        },
        useRef: (v: unknown) => ({ current: v }),
        useEffect: () => undefined,
        useCallback: (fn: unknown) => fn,
    };
    const stub = new Proxy({}, { get: (_t, k) => (k === '__esModule' ? false : () => undefined) });
    const imports: Record<string, unknown> = {
        react: { __esModule: true, default: react, ...react },
        './web/webVault': { hasVault: () => false, createVault: vi.fn(), hasUnfinishedPasskey: () => false, PasskeyNoPrfError: class extends Error {}, VaultUnreadableError: class extends Error {} },
        './web/passkeyBackup': { vaultFromExistingPasskey: vi.fn(), PasskeyAttemptAbandonedError: class extends Error {}, PasskeyBackupOfflineError: class extends Error {}, PasskeyBackupWrongPinError: class extends Error {} },
        'react-native': { View: 'View', Text: 'Text', TextInput: 'TextInput', ActivityIndicator: 'ActivityIndicator', StyleSheet: { create: (s: unknown) => s } },
    };
    const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
    const mod = { exports: {} as { default: (s: unknown) => (p: unknown) => Node } };
    new Function('require', 'module', 'exports', compiled)((name: string) => imports[name] ?? stub, mod, mod.exports);
    const Inner = () => null;
    const Gated = mod.exports.default(Inner);
    const navigation = { goBack: vi.fn(), canGoBack: () => true, navigate: vi.fn(), replace: vi.fn() };
    const render = () => { cursor = 0; return Gated({ navigation, route: params ? { params } : undefined }); };
    return { render, navigation, Inner };
}

describe('the web vault gate after "Use the Provian passkey I already have"', () => {
    it('a passkey that backs up a wallet opens that wallet\'s restore, never the create screen', () => {
        const g = gate();
        const setup = g.render();
        (setup.props.onDone as (r: unknown) => void)({ kind: 'wallet', mnemonic: 'm', walletAddress: '0xa' });
        expect(g.navigation.replace).toHaveBeenCalledWith('ImportRecoveryPhrase', { restoredMnemonic: 'm', restoredFrom: 'passkey' });
        expect(g.render().type).not.toBe(g.Inner);
    });

    it('a passkey that backs up no wallet goes on into the wrapped screen', () => {
        const g = gate();
        (g.render().props.onDone as (r: unknown) => void)({ kind: 'vault' });
        expect(g.navigation.replace).not.toHaveBeenCalled();
        expect(g.render().type).toBe(g.Inner);
    });

    it('a screen already restoring a phrase it was handed keeps that phrase', () => {
        const g = gate({ restoredMnemonic: 'handed' });
        (g.render().props.onDone as (r: unknown) => void)({ kind: 'wallet', mnemonic: 'm', walletAddress: '0xa' });
        expect(g.navigation.replace).not.toHaveBeenCalled();
        expect(g.render().type).toBe(g.Inner);
    });
});
