// @vitest-environment happy-dom
/** The receipt screens as a person meets them: a burn already made, a publish still running, a draft changed elsewhere. */
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../i18n/locales/en.json';

const FIVE = 5n * 10n ** 18n;
const h = vi.hoisted(() => ({
    openDraft: vi.fn(), publishDraft: vi.fn(), funds: vi.fn(), stage: vi.fn(), watch: vi.fn(), save: vi.fn(), discard: vi.fn(), alert: vi.fn(), goBack: vi.fn(), shut: vi.fn(), unreadable: vi.fn(), remove: vi.fn(),
}));
vi.mock('react-native', async () => {
    const { createElement } = await import('react');
    type Props = { children?: unknown; testID?: string; onPress?: () => void; accessibilityLabel?: string; value?: string; editable?: boolean; onChangeText?: (t: string) => void };
    const box = (tag: string) => ({ children, testID, onPress, accessibilityLabel }: Props) =>
        createElement(tag, { 'data-testid': testID, onClick: onPress, 'aria-label': accessibilityLabel }, children as never);
    return {
        View: box('div'), Text: box('span'), ActivityIndicator: box('i'), Alert: { alert: h.alert }, Platform: { OS: 'web' }, Share: {}, StyleSheet: { create: (s: unknown) => s },
        TextInput: ({ value, editable, onChangeText, accessibilityLabel }: Props) => createElement('input', {
            value, disabled: editable === false, 'aria-label': accessibilityLabel, onChange: (e: { target: { value: string } }) => onChangeText?.(e.target.value),
        }),
    };
});
vi.mock('react-i18next', () => {
    const t = (key: string, values: Record<string, unknown> = {}): string => {
        const find = (k: string): unknown => k.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], en);
        return String(find(key) ?? find(`${key}_other`) ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name]));
    };
    return { useTranslation: () => ({ t }) };
});
vi.mock('@react-navigation/native', async () => {
    const { useEffect } = await import('react');
    return {
        useNavigation: () => ({ navigate: vi.fn(), goBack: h.goBack }), useRoute: () => ({ params: { receiptId: 'rcp_1' } }),
        useFocusEffect: (run: () => void) => useEffect(run, [run]),
    };
});
vi.mock('../../store/walletStore', () => ({ useWalletStore: (pick: (s: { address: string }) => unknown) => pick({ address: '0x1' }) }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('../../components/ScreenActions', async () => {
    const { createElement } = await import('react');
    const button = ({ label, accessibilityLabel, onPress, children, testID }: { label?: string; accessibilityLabel?: string; onPress: () => void; children?: unknown; testID?: string }) =>
        createElement('button', { onClick: onPress, 'aria-label': accessibilityLabel ?? label, 'data-testid': testID }, (label ?? children) as never);
    return { ActionTouchable: button, PrimaryAction: button, SecondaryAction: button, DestinationRow: button };
});
vi.mock('./receiptStyles', async () => {
    const { createElement } = await import('react');
    return { ReceiptFrame: ({ children }: { children: unknown }) => createElement('main', null, children as never), receiptStyles: {} };
});
vi.mock('../../core/security/requireBiometric', () => ({ BiometricAuthError: class extends Error {} }));
vi.mock('../../core/receipts/receiptRuntime', () => ({
    openDraft: h.openDraft, publishDraft: h.publishDraft, receiptFloor: async () => FIVE, receiptFunds: h.funds, buyEthOnBase: vi.fn(),
    refreshReceipt: async () => null, downloadEvidence: vi.fn(), discardDraft: h.discard,
    receiptUnreadable: h.shut, unreadableReceipts: h.unreadable, removeUnreadable: h.remove,
}));
vi.mock('../../core/receipts/receiptStore', () => ({ receiptStore: () => ({ save: h.save, list: async () => [] }) }));
vi.mock('../../core/receipts/receiptPublish', async (original) => ({
    ...await original<typeof import('../../core/receipts/receiptPublish')>(), publishStageOf: h.stage, watchPublish: h.watch,
}));

import { ReceiptBuildError, type ReceiptState } from '../../core/receipts/receiptBuild';
import { ReceiptPublishError, type PublishStage } from '../../core/receipts/receiptPublish';
import WorkReceiptScreen from './WorkReceiptScreen';
import WorkReceiptsScreen from './WorkReceiptsScreen';

const draft: ReceiptState = {
    v: 1, receipt_id: 'rcp_1', created_at_ms: 1, issuer: { kind: 'person', address: `0x${'ab'.repeat(20)}` }, actor_id: 'user_1',
    scope: { kind: 'range', from_ms: 1, to_ms: 2 }, names: {}, link_key: 'k', acts: [], batches: [], left_out: [],
    lines: [{ kind: 'note', salt: 's1', hidden: false, text: 'First' }, { kind: 'note', salt: 's2', hidden: false, text: 'Second' }],
};
const burn = { tx_hash: `0x${'1'.repeat(64)}`, amount_atomic: FIVE.toString() };
const published: ReceiptState = { ...draft, burn, fixed: true, published: { at_ms: 1, status: 'confirming', digest: 'd' } };
const { workReceipts: words } = en;

interface Root { render(node: React.ReactNode): void; unmount(): void }
const { createRoot } = await vi.importActual<{ createRoot(at: Element): Root }>('react-dom/client');

let root: Root;
let page: HTMLElement;
const text = (): string => page.textContent ?? '';
const button = (label: string): HTMLElement | null => page.querySelector(`button[aria-label="${label}"]`);
async function press(label: string): Promise<void> {
    await act(async () => { button(label)?.click(); });
}
async function open(screen: () => React.ReactElement = WorkReceiptScreen): Promise<void> {
    page = document.createElement('div');
    root = createRoot(page);
    await act(async () => { root.render(React.createElement(screen)); });
}
const FINISH = words.finishButton;
const BURN = words.burnButton.replace('{{amount}}', '5');

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.openDraft.mockReset().mockResolvedValue(draft);
    h.publishDraft.mockReset();
    h.goBack.mockReset();
    h.alert.mockReset();
    h.shut.mockReset().mockResolvedValue(false);
    h.unreadable.mockReset().mockResolvedValue([]);
    h.remove.mockReset().mockResolvedValue(undefined);
    h.funds.mockReset().mockResolvedValue({ pvt: 0n, eth: 1n, gas: 0n });
    h.stage.mockReset().mockReturnValue(null);
    h.watch.mockReset().mockReturnValue(null);
    h.save.mockReset().mockResolvedValue(undefined);
    h.discard.mockReset().mockResolvedValue({ kind: 'removed' });
    h.alert.mockReset();
});
afterEach(async () => { await act(async () => { root.unmount(); }); });

describe('a draft whose burn is already made', () => {
    it('RED: shows Finish publishing with an empty wallet, and says the burn is kept when deleting', async () => {
        h.openDraft.mockResolvedValue({ ...draft, burn });
        await open();
        expect(button(FINISH)).not.toBeNull();
        expect(text()).not.toContain('this wallet holds');
        await press(words.deleteDraft);
        expect(h.alert.mock.calls[0][1]).toBe(words.deleteBurned);
        await press(FINISH);
        expect(h.publishDraft).toHaveBeenCalledWith('rcp_1', FIVE, expect.any(Function));
    });

    it('control: one with no burn asks for the PVT and offers no publish', async () => {
        await open();
        expect(text()).toContain('this wallet holds 0 PVT');
        expect([button(FINISH), button(BURN)]).toEqual([null, null]);
    });

    it('RED: a try that lost its reply turns the draft into a burned one', async () => {
        h.funds.mockResolvedValue({ pvt: FIVE, eth: 1n, gas: 0n });
        await open();
        h.publishDraft.mockRejectedValue(new ReceiptPublishError('BURN_NOT_FINISHED', false));
        h.openDraft.mockResolvedValue({ ...draft, burn });
        h.funds.mockResolvedValue({ pvt: 0n, eth: 1n, gas: 0n });
        await press(BURN);
        expect(button(FINISH)).not.toBeNull();
        expect(text()).toContain(words.error.BURN_NOT_FINISHED);
    });

    it('a burn that has to be made again is shown and asked for again', async () => {
        h.openDraft.mockResolvedValue({ ...draft, burn, fixed: true });
        h.funds.mockResolvedValue({ pvt: 2n * FIVE, eth: 1n, gas: 0n });
        await open();
        h.publishDraft.mockRejectedValue(new ReceiptPublishError('FLOOR_CHANGED', true));
        await press(FINISH);
        expect([button(FINISH), button(BURN)?.textContent]).toEqual([null, BURN]);
    });
});

describe('a draft opened again while it publishes', () => {
    it('RED: is locked, shows the stage, and ends as the published receipt', async () => {
        let tell: (stage: PublishStage) => void = () => undefined;
        let finish: (done: unknown) => void = () => undefined;
        h.stage.mockReturnValue('burning');
        h.watch.mockImplementation((_id: string, onStage: (stage: PublishStage) => void) => {
            tell = onStage;
            onStage('burning');
            return new Promise((r) => { finish = r; });
        });
        await open();
        expect(text()).toContain(words.stage.burning);
        expect([button(`${words.hide} 1`), button(BURN), button(words.deleteDraft)]).toEqual([null, null, null]);
        await act(async () => { tell('publishing'); });
        expect(text()).toContain(words.stage.publishing);
        await act(async () => { finish({ state: published, link: '' }); });
        expect(page.querySelector('[data-testid="receipt-link"]')).not.toBeNull();
        expect(h.publishDraft).not.toHaveBeenCalled();
    });

    it('one that ended just as the screen opened is read again', async () => {
        h.stage.mockReturnValue('publishing');
        h.openDraft.mockResolvedValueOnce(draft).mockResolvedValue(published);
        await open();
        expect(page.querySelector('[data-testid="receipt-link"]')).not.toBeNull();
    });
});

describe('a draft changed in another tab', () => {
    it('RED: a refused change shows the draft as it is now and says so', async () => {
        await open();
        h.save.mockRejectedValue(new ReceiptBuildError('DRAFT_CHANGED'));
        h.openDraft.mockResolvedValue({ ...draft, burn, fixed: true });
        await press(`${words.hide} 1`);
        expect(text()).toContain(words.problem.DRAFT_CHANGED);
        expect(text()).toContain(words.noneHidden);
        expect([button(`${words.hide} 1`), button(FINISH) === null]).toEqual([null, false]);
    });

    it('RED: deleting one that was published meanwhile keeps it, with its link', async () => {
        await open();
        await press(words.deleteDraft);
        h.discard.mockResolvedValue({ kind: 'published', state: published });
        await act(async () => { await (h.alert.mock.calls[0][2] as { onPress?: () => void }[])[1].onPress?.(); });
        expect(h.discard).toHaveBeenCalledWith(draft);
        expect(page.querySelector('[data-testid="receipt-link"]')).not.toBeNull();
    });

    it('RED: a second tap deletes nothing more, and text still being typed does not bring the draft back', async () => {
        await open();
        const title = page.querySelector(`input[aria-label="${words.field.title}"]`) as HTMLInputElement;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(title, 'Winter');
            title.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect((page.querySelector(`input[aria-label="${words.field.title}"]`) as HTMLInputElement).value).toBe('Winter');
        await press(words.deleteDraft);
        const confirm = (h.alert.mock.calls[0][2] as { onPress?: () => void }[])[1];
        await act(async () => { confirm.onPress?.(); confirm.onPress?.(); });
        expect(h.discard).toHaveBeenCalledTimes(1);
        await act(async () => { root.render(null); });
        expect(h.save).not.toHaveBeenCalled();
    });
});

describe('a receipt that can\'t be opened', () => {
    const choose = (n: number): Promise<void> => act(async () => { (h.alert.mock.lastCall?.[2] as { onPress?: () => void }[])[n].onPress?.(); });

    it('RED: is on the list, and goes only after the person reads what that can cost', async () => {
        h.unreadable.mockResolvedValue(['rcp_7']);
        await open(WorkReceiptsScreen);
        expect(text()).toContain('rcp_7');
        expect(text()).toContain(words.unreadable.note);
        expect(text()).not.toContain(words.empty);
        await press(words.unreadable.remove);
        expect(h.alert.mock.calls[0].slice(0, 2)).toEqual([words.unreadable.askTitle, words.unreadable.ask]);
        expect(words.unreadable.ask).toMatch(/can burn PVT a second time/);
        await choose(0);
        expect(h.remove).not.toHaveBeenCalled();
        h.unreadable.mockResolvedValue([]);
        await choose(1);
        expect(h.remove).toHaveBeenCalledWith('rcp_7');
        expect(text()).not.toContain('rcp_7');
    });

    it('RED: one that is still listed can be removed from its own screen, but not one that only failed to load', async () => {
        h.openDraft.mockRejectedValue(new Error('x'));
        await open();
        expect(text()).toContain(words.loadFailed);
        expect(button(words.unreadable.remove)).toBeNull();
        await act(async () => { root.unmount(); });
        h.shut.mockResolvedValue(true);
        await open();
        await press(words.unreadable.remove);
        h.remove.mockRejectedValueOnce(new Error('x'));
        await choose(1);
        expect(text()).toContain(words.unreadable.failed);
        expect(h.goBack).not.toHaveBeenCalled();
        await choose(1);
        expect(h.goBack).toHaveBeenCalledTimes(1);
    });
});
