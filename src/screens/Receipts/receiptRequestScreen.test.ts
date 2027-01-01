// @vitest-environment happy-dom
/** What a person sees when another app asks for a receipt, and what the app can and can't make happen without them. */
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../i18n/locales/en.json';

const FIVE = 5n * 10n ** 18n;
const h = vi.hoisted(() => ({
    params: { current: {} as Record<string, string> }, dispatch: vi.fn(), goBack: vi.fn(), focused: vi.fn(),
    findAsked: vi.fn(), makeAskedDraft: vi.fn(), recordsOpen: vi.fn(), readRecords: vi.fn(), returnToAsker: vi.fn(), declineAsker: vi.fn(), projects: vi.fn(),
    openDraft: vi.fn(), publishDraft: vi.fn(), load: vi.fn(), remove: vi.fn(), alert: vi.fn(),
}));
vi.mock('react-native', async () => {
    const { createElement } = await import('react');
    type Props = { children?: unknown; testID?: string; value?: string; accessibilityLabel?: string };
    const box = (tag: string) => ({ children, testID }: Props) => createElement(tag, { 'data-testid': testID }, children as never);
    return {
        View: box('div'), Text: box('span'), ActivityIndicator: box('i'), Alert: { alert: h.alert }, Platform: { OS: 'web' }, Share: {}, StyleSheet: { create: (s: unknown) => s },
        TextInput: ({ value, accessibilityLabel }: Props) => createElement('input', { value, 'aria-label': accessibilityLabel, readOnly: true }),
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
    const navigation = { navigate: vi.fn(), goBack: h.goBack, dispatch: h.dispatch, isFocused: h.focused };
    return {
        useNavigation: () => navigation, useRoute: () => ({ params: h.params.current }), useFocusEffect: (run: () => void) => useEffect(run, [run]),
        StackActions: { replace: (name: string, params: unknown) => ({ replace: name, params }) },
    };
});
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('../../components/ScreenActions', async () => {
    const { createElement } = await import('react');
    const button = ({ label, accessibilityLabel, onPress, children, testID, disabled, selected }: {
        label?: string; accessibilityLabel?: string; onPress: () => void; children?: unknown; testID?: string; disabled?: boolean; selected?: boolean;
    }) => createElement('button', { onClick: onPress, disabled, 'aria-pressed': selected, 'aria-label': accessibilityLabel ?? label, 'data-testid': testID }, (label ?? children) as never);
    return { ActionTouchable: button, PrimaryAction: button, SecondaryAction: button, ChoiceChip: button };
});
vi.mock('./receiptStyles', async () => {
    const { createElement } = await import('react');
    return { ReceiptFrame: ({ children }: { children: unknown }) => createElement('main', null, children as never), receiptStyles: {} };
});
vi.mock('../../core/security/requireBiometric', () => ({ BiometricAuthError: class extends Error {} }));
vi.mock('../../core/receipts/receiptRuntime', () => ({
    findAsked: h.findAsked, makeAskedDraft: h.makeAskedDraft, recordsOpen: h.recordsOpen, readRecords: h.readRecords, projectsIn: h.projects,
    returnToAsker: h.returnToAsker, declineAsker: h.declineAsker, openDraft: h.openDraft, publishDraft: h.publishDraft,
    receiptFloor: async () => FIVE, receiptFunds: async () => ({ pvt: 2n * FIVE, eth: 1n, gas: 0n }), buyEthOnBase: vi.fn(), refreshReceipt: async () => null, downloadEvidence: vi.fn(),
}));
vi.mock('../../core/receipts/receiptStore', () => ({ receiptStore: () => ({ save: vi.fn(async () => undefined), remove: h.remove, load: h.load }) }));
vi.mock('../../core/receipts/receiptPublish', async (original) => ({
    ...await original<typeof import('../../core/receipts/receiptPublish')>(), publishStageOf: () => null, watchPublish: () => null,
}));

import type { ReceiptState } from '../../core/receipts/receiptBuild';
import ReceiptRequestScreen from './ReceiptRequestScreen';
import WorkReceiptScreen from './WorkReceiptScreen';

const HOST = 'work.example.com';
const request = { v: 1, app: 'Provian Support', return_url: `https://${HOST}/back`, state: 's1', from_ms: 1_000, to_ms: 2_000 };
const link = (over: object = {}): string => Buffer.from(JSON.stringify({ ...request, ...over })).toString('base64url');
const { workReceipts: words } = en;
const withHost = (text: string): string => text.replace('{{host}}', HOST);
const DECLINE = withHost(words.request.decline);
const BACK = withHost(words.request.return);

interface Root { render(node: React.ReactNode): void; unmount(): void }
const { createRoot } = await vi.importActual<{ createRoot(at: Element): Root }>('react-dom/client');
let root: Root;
let page: HTMLElement;
const text = (): string => page.textContent ?? '';
const button = (label: string): HTMLButtonElement | null => page.querySelector(`button[aria-label="${label}"]`);
const press = (label: string): Promise<void> => act(async () => { button(label)?.click(); });
async function open(screen: () => React.ReactElement, params: Record<string, string>): Promise<void> {
    h.params.current = params;
    page = document.createElement('div');
    root = createRoot(page);
    await act(async () => { root.render(React.createElement(screen)); });
}
const ask = (over: object = {}): Promise<void> => open(ReceiptRequestScreen, { r: link(over) });

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.values(h).forEach((f) => { if ('mockReset' in f) f.mockReset(); });
    h.findAsked.mockResolvedValue(null);
    h.makeAskedDraft.mockResolvedValue({ receiptId: 'rcp_1', leftOut: [] });
    h.recordsOpen.mockResolvedValue(true);
    h.readRecords.mockResolvedValue({});
    h.projects.mockReturnValue([{ name: 'acme/site' }, { name: 'acme/app' }]);
    h.focused.mockReturnValue(true);
    h.returnToAsker.mockResolvedValue(undefined);
    h.declineAsker.mockResolvedValue(undefined);
});
afterEach(async () => { await act(async () => { root.unmount(); }); });

describe('the request', () => {
    it('shows the host it goes back to, and the app\'s name only as what the link says', async () => {
        await ask();
        expect(page.querySelector('[data-testid="asker-host"]')?.textContent).toBe(HOST);
        expect(text()).toContain('The link says it is from “Provian Support”. Provian has not checked that.');
        expect(text()).not.toContain(words.request.otherLetters);
    });

    it('RED: a look-alike host in another alphabet is shown in its xn-- form, with a warning', async () => {
        await ask({ return_url: 'https://xn--pypal-4ve.com/' });
        expect(page.querySelector('[data-testid="asker-host"]')?.textContent).toBe('xn--pypal-4ve.com');
        expect(text()).toContain(words.request.otherLetters);
    });

    it.each([['', 'link'], [link({ amount: 1 }), 'unknown_field'], [link({ return_url: 'javascript:alert(1)' }), 'return_url']])('RED: a request that can\'t be used reads nothing and sends nobody anywhere', async (r, code) => {
        await open(ReceiptRequestScreen, { r });
        expect(text()).toContain(words.request.refusedTitle);
        expect(text()).toContain(code);
        await press(en.common.close);
        expect(h.goBack).toHaveBeenCalled();
        for (const f of [h.findAsked, h.readRecords, h.makeAskedDraft, h.declineAsker, h.returnToAsker]) expect(f).not.toHaveBeenCalled();
    });

    it('RED: brings up no Face ID or passkey prompt until the person taps', async () => {
        h.recordsOpen.mockResolvedValue(false);
        await ask({ records: ['acme/site'] });
        expect(h.readRecords).not.toHaveBeenCalled();
        await press(words.makeDraft);
        expect(h.readRecords).toHaveBeenCalledTimes(1);
        expect(h.dispatch).toHaveBeenCalledWith({ replace: 'WorkReceipt', params: { receiptId: 'rcp_1' } });
    });

    it('goes straight to the draft when every project it names is there', async () => {
        await ask({ records: ['ACME/Site'] });
        expect(h.makeAskedDraft).toHaveBeenCalledWith({}, expect.objectContaining({ state: 's1' }), HOST, ['acme/site']);
        expect(h.dispatch).toHaveBeenCalledWith({ replace: 'WorkReceipt', params: { receiptId: 'rcp_1' } });
    });

    it('asks which projects when it names none, or one that isn\'t there', async () => {
        await ask({ records: ['acme/site', 'acme/gone'] });
        expect(h.makeAskedDraft).not.toHaveBeenCalled();
        expect(page.querySelector('[data-testid="missing-projects"]')?.textContent).toContain('acme/gone');
        expect(button('acme/site')?.getAttribute('aria-pressed')).toBe('true');
        await press('acme/app');
        await press(words.makeDraft);
        expect(h.makeAskedDraft.mock.calls[0][3]).toEqual(['acme/site', 'acme/app']);
    });

    it('everything in the dates is a choice of its own, never the default', async () => {
        await ask();
        expect(button(words.makeDraft)?.disabled).toBe(true);
        await press(words.request.everything);
        await press(words.makeDraft);
        expect(h.makeAskedDraft.mock.calls[0][3]).toBeUndefined();
        expect(button(words.request.onlyBrought)).toBeNull();
    });

    it('a request with notes can be published without any recorded work', async () => {
        await ask({ notes: ['Done'] });
        await press(words.request.onlyBrought);
        await press(words.makeDraft);
        expect(h.makeAskedDraft.mock.calls[0][3]).toEqual([]);
    });

    it('opened again, shows the receipt it already made and reads nothing', async () => {
        h.findAsked.mockResolvedValue('rcp_9');
        await ask();
        expect(h.dispatch).toHaveBeenCalledWith({ replace: 'WorkReceipt', params: { receiptId: 'rcp_9' } });
        expect(h.readRecords).not.toHaveBeenCalled();
    });

    it('another link over this one starts over with that request', async () => {
        await ask();
        h.params.current = { r: link({ return_url: 'https://other.example/', state: 's2' }) };
        await act(async () => { root.render(React.createElement(ReceiptRequestScreen)); });
        expect(page.querySelector('[data-testid="asker-host"]')?.textContent).toBe('other.example');
        expect(h.findAsked).toHaveBeenLastCalledWith({ host: 'other.example', state: 's2' });
    });

    it('declining goes back with a no, and only on a tap', async () => {
        await ask();
        expect(h.declineAsker).not.toHaveBeenCalled();
        await press(DECLINE);
        expect(h.declineAsker).toHaveBeenCalledWith(expect.objectContaining({ return_url: request.return_url, state: 's1' }));
    });
});

const asker = { app: 'Example', host: HOST, return_url: request.return_url, state: 's1' };
const draft: ReceiptState = {
    v: 1, receipt_id: 'rcp_1', created_at_ms: 1, issuer: { kind: 'person', address: `0x${'ab'.repeat(20)}` }, actor_id: 'user_1', asker,
    scope: { kind: 'range', from_ms: 1, to_ms: 2 }, names: {}, link_key: 'k', acts: [], batches: [], left_out: [],
    lines: [
        { kind: 'measure', salt: 's1', hidden: false, asked: true, from_ms: 1, to_ms: 2, measures: { commits: 3, directed_share_bps: 2_550 } },
        { kind: 'note', salt: 's2', hidden: false, text: 'Mine' },
    ],
};
const burn = { tx_hash: `0x${'1'.repeat(64)}`, amount_atomic: FIVE.toString() };
const published: ReceiptState = { ...draft, burn, fixed: true, published: { at_ms: 1, status: 'confirmed', digest: 'd' } };
const BURN = words.burnButton.replace('{{amount}}', '5');
const receipt = (state: ReceiptState): Promise<void> => { h.openDraft.mockResolvedValue(state); h.load.mockResolvedValue(state); return open(WorkReceiptScreen, { receiptId: 'rcp_1' }); };
const confirmRemoval = (): Promise<void> => act(async () => { await (h.alert.mock.calls[0][2] as { onPress?: () => void }[])[1].onPress?.(); });

describe('its draft', () => {
    it('says who gets it, which lines the app brought, and that nothing on it is proven', async () => {
        await receipt(draft);
        expect(page.querySelector('[data-testid="asker-host"]')?.textContent).toBe(HOST);
        const [figures, note] = [1, 2].map((n) => page.querySelector(`[data-testid="line-${n}"]`)?.textContent ?? '');
        expect(figures).toContain(words.figures);
        expect(figures).toContain('Commits: 3 · Directed by you: 25.5%');
        expect(figures).toContain(`From ${HOST}. Recorded, not proven.`);
        expect(figures).not.toContain(words.witness.recorder);
        expect(note).not.toContain(`From ${HOST}`);
        expect(text()).toContain(withHost(words.request.broughtNote));
        expect(page.querySelector('[data-testid="nothing-proven"]')).not.toBeNull();
    });

    it('control: a draft nobody asked for has none of that and is deleted as before', async () => {
        const { asker: _asker, ...own } = draft;
        await receipt(own);
        expect(page.querySelector('[data-testid="asker"]')).toBeNull();
        await press(words.deleteDraft);
        await confirmRemoval();
        expect(h.remove).toHaveBeenCalledWith('rcp_1');
        expect(h.declineAsker).not.toHaveBeenCalled();
    });

    it('goes back by itself once, after the person published it here', async () => {
        await receipt(draft);
        expect(h.returnToAsker).not.toHaveBeenCalled();
        h.publishDraft.mockResolvedValue({ state: published, link: '' });
        await press(BURN);
        expect(h.returnToAsker).toHaveBeenCalledTimes(1);
        expect(h.returnToAsker).toHaveBeenCalledWith(published);
        await press(BACK);
        expect(h.returnToAsker).toHaveBeenCalledTimes(2);
    });

    it('RED: one that was already published goes back only on a tap', async () => {
        await receipt(published);
        expect(h.returnToAsker).not.toHaveBeenCalled();
        await press(BACK);
        expect(h.returnToAsker).toHaveBeenCalledTimes(1);
    });

    it('RED: one that finishes behind another screen does not take the person away from it', async () => {
        await receipt(draft);
        h.focused.mockReturnValue(false);
        h.publishDraft.mockResolvedValue({ state: published, link: '' });
        await press(BURN);
        expect(h.returnToAsker).not.toHaveBeenCalled();
        expect(button(BACK)).not.toBeNull();
    });

    it('RED: one another tab published meanwhile is shown, and goes back only on a tap', async () => {
        await receipt(draft);
        await press(DECLINE);
        h.load.mockResolvedValue(published);
        await confirmRemoval();
        expect(button(BACK)).not.toBeNull();
        for (const f of [h.returnToAsker, h.declineAsker, h.remove]) expect(f).not.toHaveBeenCalled();
    });

    it('declining deletes the draft and goes back with a no', async () => {
        await receipt(draft);
        await press(DECLINE);
        expect(h.alert.mock.calls[0][1]).toBe(words.request.declineAsk);
        expect(h.declineAsker).not.toHaveBeenCalled();
        await confirmRemoval();
        expect(h.remove).toHaveBeenCalledWith('rcp_1');
        expect(h.declineAsker).toHaveBeenCalledWith(asker);
    });

    it('RED: once its burn is made, here or in another tab, the app is not told there is no receipt', async () => {
        await receipt(draft);
        await press(DECLINE);
        h.load.mockResolvedValue({ ...draft, burn, fixed: true });
        h.openDraft.mockResolvedValue({ ...draft, burn, fixed: true });
        await confirmRemoval();
        expect(h.remove).not.toHaveBeenCalled();
        expect(h.declineAsker).not.toHaveBeenCalled();
        expect([button(DECLINE), button(words.deleteDraft) === null]).toEqual([null, false]);
    });
});
