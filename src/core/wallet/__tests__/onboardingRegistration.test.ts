import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { APPROVED_REGISTRATION_RETRY_DELAYS_MS, registerWhileApproved } from '../humanWalletAddressProof';

// Execute the screen's actual setup finisher; React Native rendering is irrelevant to its action lifetime.
const source = readFileSync('src/screens/Onboarding/BiometricSetupScreen.tsx', 'utf8');
const ast = ts.createSourceFile('screen.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let finisher: ts.ArrowFunction | undefined;
const calls: ts.CallExpression[] = [];
function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'finishSetup' && node.initializer && ts.isArrowFunction(node.initializer)) finisher = node.initializer;
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'finishSetup') calls.push(node);
    ts.forEachChild(node, visit);
}
visit(ast);
function setup(register: () => Promise<boolean>, approvalLive: () => boolean = () => true) {
    if (!finisher) throw new Error('No setup finisher found');
    const relay = { ensureHumanWalletRegistered: vi.fn(register) };
    const storage = { setItem: vi.fn(async () => undefined) };
    const navigate = vi.fn();
    const updateStep = vi.fn();
    const releaseNotice = vi.fn();
    const holdSlowStepNotice = vi.fn(() => releaseNotice);
    const t = (key: string) => key;
    const js = ts.transpileModule(`const finish = ${finisher.getText(ast)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const sleeps: number[] = [];
    // The screen's own retry helper, with its pauses recorded instead of waited.
    const retry = (deps: Parameters<typeof registerWhileApproved>[0]) =>
        registerWhileApproved({ ...deps, sleep: async (ms) => { sleeps.push(ms); } });
    const finish = new Function('RelayAPIService', 'setAddress', 'AsyncStorage', 'setTimeout', 'navigation', 'updateStep', 't', 'holdSlowStepNotice', 'registerWhileApproved', 'isBiometricActionValid', js + ';return finish;')(relay, vi.fn(), storage, (fn: () => void) => fn(), { navigate }, updateStep, t, holdSlowStepNotice, retry, approvalLive) as (address: string, action: object) => Promise<void>;
    return { finish, relay, storage, navigate, updateStep, releaseNotice, sleeps };
}
/** RED control: the screen at bc4c34f7 sealed `actionType: 'wallet_created'` here, and this failed. */
export function sealsOwnWalletBirth(screen: string): boolean {
    return /createEnvelope\(\s*\{[^}]*actionType:\s*'wallet_created'/s.test(screen);
}
describe('first-session onboarding registration', () => {
    it('does not seal the phone\'s own "wallet created": the relay authors the birth record at registration', () => {
        expect(sealsOwnWalletBirth("await ProvenanceEnvelopeManager.createEnvelope({\n actionType: 'wallet_created',")).toBe(true);
        expect(sealsOwnWalletBirth(source)).toBe(false);
    });
    it('both fresh and resumed setup await the finisher with their live action', () => {
        expect(calls).toHaveLength(2);
        for (const call of calls) {
            expect(ts.isAwaitExpression(call.parent)).toBe(true);
            expect(call.arguments[1]?.getText(ast)).toBe('biometricAction');
        }
    });
    it('keeps setup open until the same approved action finishes registration', async () => {
        let resolve!: (ok: boolean) => void;
        const pending = new Promise<boolean>(r => { resolve = r; });
        const s = setup(() => pending);
        const action = { nativeId: 'creation' };
        const completed = s.finish('0xabc', action);
        expect(s.relay.ensureHumanWalletRegistered).toHaveBeenCalledWith('0xabc', undefined, action);
        expect(s.navigate).not.toHaveBeenCalled();
        expect(s.storage.setItem).not.toHaveBeenCalled();
        expect(s.updateStep).toHaveBeenCalledWith('register', 'active', 'slowStep.ownership_on_chain');
        expect(s.releaseNotice).not.toHaveBeenCalled();
        resolve(true);
        await completed;
        expect(s.releaseNotice).toHaveBeenCalledOnce();
        expect(s.updateStep).toHaveBeenLastCalledWith('register', 'done', undefined);
        expect(s.navigate).toHaveBeenCalledWith('CloudBackupConfirm');
    });
    it('continues through mandatory backup when registration is refused', async () => {
        const s = setup(async () => false);
        await expect(s.finish('0xabc', {})).resolves.toBeUndefined();
        expect(s.updateStep).toHaveBeenLastCalledWith('register', 'done', 'biometricSetup.detailRegisterLater');
        expect(s.navigate).toHaveBeenCalledExactlyOnceWith('CloudBackupConfirm');
        expect(s.storage.setItem).toHaveBeenCalledWith('@provian_device_key_created', 'true');
    });
    it('retries a transient registration failure inside the same approval', async () => {
        const answers = [false, false, true];
        const s = setup(async () => answers.shift() ?? false);
        const action = { nativeId: 'creation' };
        await s.finish('0xabc', action);
        expect(s.relay.ensureHumanWalletRegistered).toHaveBeenCalledTimes(3);
        for (const call of s.relay.ensureHumanWalletRegistered.mock.calls) expect(call).toEqual(['0xabc', undefined, action]);
        expect(s.sleeps).toEqual(APPROVED_REGISTRATION_RETRY_DELAYS_MS.slice(0, 2));
        expect(s.updateStep).toHaveBeenLastCalledWith('register', 'done', undefined);
    });
    it('tries every retry before handing a refused registration to the backup and unlock steps', async () => {
        const s = setup(async () => false);
        await s.finish('0xabc', {});
        expect(s.relay.ensureHumanWalletRegistered).toHaveBeenCalledTimes(APPROVED_REGISTRATION_RETRY_DELAYS_MS.length + 1);
    });
    it('stops retrying once the approval has ended', async () => {
        let live = true;
        const s = setup(async () => { live = false; return false; }, () => live);
        await s.finish('0xabc', {});
        expect(s.relay.ensureHumanWalletRegistered).toHaveBeenCalledOnce();
        expect(s.updateStep).toHaveBeenLastCalledWith('register', 'done', 'biometricSetup.detailRegisterLater');
    });
    it('continues through mandatory backup when registration throws', async () => {
        const s = setup(async () => { throw new Error('offline'); });
        await expect(s.finish('0xabc', {})).resolves.toBeUndefined();
        expect(s.navigate).toHaveBeenCalledExactlyOnceWith('CloudBackupConfirm');
        expect(s.storage.setItem).toHaveBeenCalledWith('@provian_device_key_created', 'true');
    });
});
