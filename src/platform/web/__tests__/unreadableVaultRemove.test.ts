/**
 * A browser whose vault record cannot be read: the setup and passkey-restore screens offer its
 * removal (never write over it), behind the lock screen's confirmation. Runs the real
 * UnreadableVaultRemove.tsx compiled with host elements: nothing is removed until the person confirms;
 * a confirmed removal runs the shared wipe and lets the screen go on; a failed one is reported.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const source = readFileSync(resolve(__dirname, '../UnreadableVaultRemove.tsx'), 'utf8');
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
type AlertButton = { text?: string; style?: string; onPress?: () => unknown };

function mount(wipeFails = false) {
    const alert = vi.fn();
    const clearLocalWallet = vi.fn(async () => { if (wipeFails) throw new Error('local_wipe_incomplete:browserStorage'); });
    const resetOnboarding = vi.fn();
    const onRemoved = vi.fn();
    const react = {
        createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
        useState: (v: unknown) => [v, () => undefined],
    };
    const imports: Record<string, unknown> = {
        react: { __esModule: true, default: react, ...react },
        'react-native': { Alert: { alert }, StyleSheet: { create: (s: unknown) => s }, Text: 'Text', View: 'View' },
        'react-i18next': { useTranslation: () => ({ t: (k: string) => k }) },
        '../../components/ScreenActions': { ActionTouchable: 'Touchable' },
        '../../constants/theme': { COLORS: {}, SPACING: {} },
        '../../core/wallet/clearLocalWallet': { clearLocalWallet },
        '../../store/walletStore': { useWalletStore: { getState: () => ({ resetOnboarding }) } },
    };
    const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
    const mod = { exports: {} as { default: (p: { onRemoved: () => void }) => Node } };
    new Function('require', 'module', 'exports', compiled)((name: string) => imports[name], mod, mod.exports);
    const tree = mod.exports.default({ onRemoved });
    const walk = (n: unknown): Node[] => (n && typeof n === 'object' && 'props' in n ? [n as Node, ...(n as Node).children.flatMap(walk)] : []);
    const button = walk(tree).find((n) => n.props.testID === 'web-vault-unreadable-remove')!;
    return { tree, button, alert, clearLocalWallet, resetOnboarding, onRemoved };
}

describe('removing an unreadable browser vault', () => {
    it('says what happened and removes nothing until the person confirms', () => {
        const m = mount();
        expect(JSON.stringify(m.tree)).toContain('webApp.vault.unreadable');
        (m.button.props.onPress as () => void)();
        expect(m.clearLocalWallet).not.toHaveBeenCalled();
        const buttons = m.alert.mock.calls[0][2] as AlertButton[];
        buttons.find((b) => b.style === 'cancel')!.onPress?.();
        expect(m.clearLocalWallet).not.toHaveBeenCalled();
    });

    it('a confirmed removal runs the shared wipe and lets the screen go on', async () => {
        const m = mount();
        (m.button.props.onPress as () => void)();
        await (m.alert.mock.calls[0][2] as AlertButton[]).find((b) => b.style === 'destructive')!.onPress!();
        expect(m.clearLocalWallet).toHaveBeenCalledTimes(1);
        expect(m.resetOnboarding).toHaveBeenCalledTimes(1);
        expect(m.onRemoved).toHaveBeenCalledTimes(1);
    });

    it('a removal that fails is reported and the screen stays', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const m = mount(true);
        (m.button.props.onPress as () => void)();
        await (m.alert.mock.calls[0][2] as AlertButton[]).find((b) => b.style === 'destructive')!.onPress!();
        expect(m.onRemoved).not.toHaveBeenCalled();
        expect(m.alert.mock.calls.at(-1)?.[0]).toBe('webApp.removeWallet.failedTitle');
    });
});
