/**
 * A restored wallet counts as backed up only when a backup of it exists. This runs the real restore
 * screen (ImportRecoveryPhraseScreen.tsx, compiled here with host elements and synchronous hooks) over
 * the real backup gate (backupRequirement, phraseBackup, passkeyBackupMark) and an in-memory
 * AsyncStorage, and drives each way a phrase arrives:
 *  - typed: the person typed every word; that phrase is the wallet's backup and the wallet opens;
 *  - passkey: the passkey backup the restore just opened is the backup; the wallet opens, and it is
 *    recorded as a passkey backup, never as a confirmed phrase;
 *  - QR handoff: no backup comes with it; the wallet goes to the required backup like a new wallet,
 *    and stays owed until a backup exists. A handed-in phrase that does not say where it came from
 *    counts as a handoff.
 *
 * RED control, recorded by hand 2026-12-05: against `git show HEAD:src/screens/Recovery/ImportRecoveryPhraseScreen.tsx`
 * (with HEAD's backupRequirement) the handoff and unlabelled cases fail: the wallet opens to MainTabs
 * and the phrase is recorded as confirmed; the passkey case fails on the confirmed-phrase record.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const store = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
    getItem: async (k: string) => store.get(k) ?? null,
    setItem: async (k: string, v: string) => { store.set(k, v); },
    removeItem: async (k: string) => { store.delete(k); },
    multiSet: async (pairs: [string, string][]) => { for (const [k, v] of pairs) store.set(k, v); },
} }));

import * as backupRequirement from '../../core/recovery/cloud/backupRequirement';
import { PHRASE_BACKUP_KEY } from '../../core/recovery/phraseBackup';
import { PASSKEY_BACKUP_MARK } from '../../core/recovery/passkeyBackupMark';

const source = readFileSync(resolve(__dirname, 'ImportRecoveryPhraseScreen.tsx'), 'utf8');
const ADDRESS = '0x1111111111111111111111111111111111111111';
const PHRASE = Array(12).fill('abandon').join(' ');

type Params = { restoredMnemonic?: string; restoredFrom?: 'passkey' | 'handoff' };

async function restore(params: Params | undefined, opts: { cloudBackup?: boolean } = {}) {
    const dispatched: unknown[] = [];
    const state: unknown[] = [];
    let cursor = 0;
    let rendered = false;
    const effects: Array<() => unknown> = [];
    const react = {
        createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children }),
        useState: (initial: unknown) => {
            const i = cursor++;
            if (!(i in state)) state[i] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
            return [state[i], (v: unknown) => { state[i] = typeof v === 'function' ? (v as (p: unknown) => unknown)(state[i]) : v; }];
        },
        useRef: (initial: unknown) => {
            const i = cursor++;
            if (!(i in state)) state[i] = { current: initial };
            return state[i];
        },
        useCallback: (fn: unknown) => fn,
        useEffect: (fn: () => unknown) => { if (!rendered) effects.push(fn); },
    };
    const hasCloudBackup = vi.fn(async () => opts.cloudBackup === true);
    const imports: Record<string, unknown> = {
        react,
        'react-native': {
            ScrollView: 'ScrollView', View: 'View', Text: 'Text', TextInput: 'TextInput', ActivityIndicator: 'ActivityIndicator',
            Alert: { alert: vi.fn() }, StyleSheet: { create: (s: unknown) => s }, Platform: { OS: 'web', select: (o: Record<string, unknown>) => o.web ?? o.default },
        },
        '../../components/ScreenActions': { ActionTouchable: 'Touchable' },
        '../../i18n/displayCopy': { errorDisplayCopy: (s: string) => s },
        '../../core/security/biometricOrFallback': { withBiometricOrFallback: async (_r: string, run: (a: unknown) => unknown) => run({ id: 'action' }) },
        '../../core/meter/phoneMeterRuntime': { onWalletUnlocked: vi.fn(async () => undefined), preparePeCloudAccess: vi.fn(async () => true) },
        '../../platform/desktopLayout': { useContentWidth: () => 400 },
        'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
        '@react-navigation/native': { CommonActions: { reset: (s: unknown) => ({ type: 'RESET', payload: s }) } },
        '@expo/vector-icons': { Ionicons: 'Ionicons' },
        'expo-clipboard': {},
        'expo-local-authentication': {},
        '@react-native-async-storage/async-storage': (await import('@react-native-async-storage/async-storage')),
        '../../constants/theme': { COLORS: {}, SPACING: {}, BORDER_RADIUS: {} },
        '../../core/wallet/SeedManager': {
            default: {
                validate: () => true,
                hasSeed: async () => false,
                seedMatches: async () => false,
                importMnemonic: vi.fn(async () => undefined),
                getEVMAddress: async () => ADDRESS,
            },
            OverwriteConfirmationRequired: class extends Error {},
        },
        '../../core/recovery/applyCloudRecovery': { REQUIRED_CONFIRMATION_PHRASE: 'REPLACE' },
        '../../core/recourse/human-break-recovery': { discoverHumanAccountForRestore: async () => null },
        '../../core/recourse/human-account': { installHumanAccountSelection: vi.fn(), installHumanHashAccountSelection: vi.fn() },
        '../../core/protocol/runtime': { ownerChainNetwork: () => 'base' },
        '../../core/recovery/restoreActivityHistory': { restoreActivityHistory: async () => ({ status: 'restored', restoredCount: 0, source: 'none' }) },
        '../../core/recovery/registerRecoveredWallet': { registerRecoveredHumanWallet: vi.fn(async () => undefined) },
        '../../core/chains/solana/solanaAddressProof': { ensureSolanaAddressProven: vi.fn() },
        '../../core/meter/outputSigningRuntime': { ensureAppOutputKeyRegistered: vi.fn() },
        '../../services/RelayAPIService': { default: {} },
        '../../core/recovery/cloud/CloudBackupV2': { hasCloudBackup },
        '../../core/recovery/cloud/backupRequirement': backupRequirement,
        '../../store/walletStore': { useWalletStore: () => ({ setAddress: vi.fn(), completeOnboarding: vi.fn() }) },
        'react-i18next': { useTranslation: () => ({ t: (k: string) => k }) },
        '../../components/BackButton': { default: 'BackButton' },
        './wordGridColumns': { WORD_GRID: {}, wordGridColumns: () => 3 },
        '../../hooks/useSensitiveDisplay': { useSecretScreenProtection: () => undefined },
        '../../core/provenance/ProvenanceEnvelopeManager': { default: { createEnvelope: vi.fn(async () => undefined) } },
    };
    const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
    const mod = { exports: {} as { default: (p: unknown) => unknown } };
    new Function('require', 'module', 'exports', compiled)((name: string) => {
        if (!(name in imports)) throw new Error(`Unmocked import ${name}`);
        const value = imports[name] as Record<string, unknown>;
        // As an ES module: `default` is the module's default export, or the module itself.
        return { __esModule: true, ...value, default: 'default' in value ? value.default : value };
    }, mod, mod.exports);
    const navigation = { navigate: vi.fn(), goBack: vi.fn(), dispatch: (a: unknown) => { dispatched.push(a); } };
    const render = () => { cursor = 0; const tree = mod.exports.default({ navigation, route: params ? { params } : undefined }); rendered = true; return tree; };
    render();
    return { render, effects, dispatched, hasCloudBackup };
}

/** Run the screen's mount effects (the handed-in restore) and wait until it navigates. */
async function settle(screen: Awaited<ReturnType<typeof restore>>): Promise<string> {
    for (const effect of screen.effects) effect();
    for (let i = 0; i < 200 && screen.dispatched.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    const action = screen.dispatched[0] as { payload: { routes: Array<{ name: string }> } } | undefined;
    if (!action) throw new Error('the restore never navigated');
    return action.payload.routes[0].name;
}

beforeEach(() => store.clear());

describe('where a restored wallet goes, by how its phrase arrived', () => {
    it('a wallet received by QR code goes to the required backup and stays owed; nothing records a phrase backup', async () => {
        const target = await settle(await restore({ restoredMnemonic: PHRASE, restoredFrom: 'handoff' }));
        expect(target).toBe('CloudBackupConfirm');
        expect(store.has(PHRASE_BACKUP_KEY)).toBe(false);
        expect(store.has(PASSKEY_BACKUP_MARK)).toBe(false);
        expect(await backupRequirement.pendingBackupRequirement()).toBe(ADDRESS);
        // The next unlock still sends it to the backup screen.
        expect(await backupRequirement.resolveBackupGate(ADDRESS, async () => false)).toBe('backup');
    });

    it('a handed-in phrase that does not say where it came from counts as a handoff', async () => {
        expect(await settle(await restore({ restoredMnemonic: PHRASE }))).toBe('CloudBackupConfirm');
        expect(store.has(PHRASE_BACKUP_KEY)).toBe(false);
    });

    it('a QR-received wallet that already has a cloud backup of its own opens', async () => {
        expect(await settle(await restore({ restoredMnemonic: PHRASE, restoredFrom: 'handoff' }, { cloudBackup: true }))).toBe('MainTabs');
        expect(await backupRequirement.pendingBackupRequirement()).toBeNull();
    });

    it('a passkey restore opens through its passkey backup, never recorded as a confirmed phrase', async () => {
        expect(await settle(await restore({ restoredMnemonic: PHRASE, restoredFrom: 'passkey' }))).toBe('MainTabs');
        expect(store.get(PASSKEY_BACKUP_MARK)).toBe(ADDRESS);
        expect(store.has(PHRASE_BACKUP_KEY)).toBe(false);
        expect(await backupRequirement.pendingBackupRequirement()).toBeNull();
    });

    it('a typed phrase is the wallet\'s backup: it opens and the phrase is recorded', async () => {
        const screen = await restore(undefined);
        // Type the words through the screen's own field handler, then press Restore.
        const tree = screen.render() as unknown;
        const all: Array<{ type: unknown; props: Record<string, unknown> }> = [];
        const walk = (n: unknown) => {
            if (!n || typeof n !== 'object') return;
            const node = n as { type: unknown; props: Record<string, unknown>; children: unknown[] };
            if ('props' in node) all.push(node);
            for (const c of [node.children, node.props?.children].flat(Infinity)) walk(c);
        };
        walk(tree);
        const firstWord = all.find((n) => n.type === 'TextInput' && typeof n.props.onChangeText === 'function');
        expect(firstWord).toBeDefined();
        (firstWord!.props.onChangeText as (v: string) => void)(PHRASE);
        const after = screen.render();
        all.length = 0;
        walk(after);
        const restoreButtons = all.filter((n) => n.type === 'Touchable' && typeof n.props.onPress === 'function' && n.props.disabled === false);
        for (const button of restoreButtons) {
            (button.props.onPress as () => unknown)();
            for (let i = 0; i < 50 && screen.dispatched.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
            if (screen.dispatched.length > 0) break;
        }
        const action = screen.dispatched[0] as { payload: { routes: Array<{ name: string }> } } | undefined;
        expect(action?.payload.routes[0].name).toBe('MainTabs');
        expect(store.get(PHRASE_BACKUP_KEY)).toBe(ADDRESS);
    });
});
