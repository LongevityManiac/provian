// @vitest-environment happy-dom
/** What a person sees when another app asks for a receipt, and what the app can and can't make happen without them. */
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../i18n/locales/en.json';

const FIVE = 5n * 10n ** 18n;
const h = vi.hoisted(() => ({
    params: { current: {} as Record<string, string> }, dispatch: vi.fn(), navigate: vi.fn(), goBack: vi.fn(), unreadable: vi.fn(), removeUnreadable: vi.fn(), focused: vi.fn(),
    findAsked: vi.fn(), makeAskedDraft: vi.fn(), recordsOpen: vi.fn(), readRecords: vi.fn(), returnToAsker: vi.fn(), declineRequest: vi.fn(), discardDraft: vi.fn(), projects: vi.fn(),
    receiptFunds: vi.fn(), openDraft: vi.fn(), publishDraft: vi.fn(), alert: vi.fn(), refresh: vi.fn(),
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
    const navigation = { navigate: h.navigate, goBack: h.goBack, dispatch: h.dispatch, isFocused: h.focused };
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
    returnToAsker: h.returnToAsker, declineRequest: h.declineRequest, discardDraft: h.discardDraft, openDraft: h.openDraft, publishDraft: h.publishDraft,
    receiptFloor: async () => FIVE, receiptFunds: h.receiptFunds, buyEthOnBase: vi.fn(), refreshReceipt: h.refresh, downloadEvidence: vi.fn(),
    receiptUnreadable: async () => false, unreadableReceipts: h.unreadable, removeUnreadable: h.removeUnreadable,
}));
vi.mock('../../core/receipts/receiptStore', () => ({ receiptStore: () => ({ save: vi.fn(async () => undefined) }) }));
vi.mock('../../core/receipts/receiptPublish', async (original) => ({
    ...await original<typeof import('../../core/receipts/receiptPublish')>(), publishStageOf: () => null, watchPublish: () => null,
}));

import { ReceiptBuildError, type ReceiptState } from '../../core/receipts/receiptBuild';
import { ReceiptPublishError } from '../../core/receipts/receiptPublish';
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
    h.receiptFunds.mockResolvedValue({ pvt: 2n * FIVE, eth: 1n, gas: 0n });
    h.findAsked.mockResolvedValue(null);
    h.makeAskedDraft.mockResolvedValue({ made: { receiptId: 'rcp_1' }, leftOut: [] });
    h.recordsOpen.mockResolvedValue(true);
    h.unreadable.mockResolvedValue([]);
    h.readRecords.mockResolvedValue({});
    h.projects.mockReturnValue([{ name: 'acme/site' }, { name: 'acme/app' }]);
    h.focused.mockReturnValue(true);
    h.returnToAsker.mockResolvedValue(undefined);
    h.declineRequest.mockResolvedValue(null);
    h.discardDraft.mockResolvedValue({ kind: 'removed' });
    h.refresh.mockResolvedValue(null);
});
afterEach(async () => { await act(async () => { root.unmount(); }); });

describe('the request', () => {
    it('shows the host it goes back to, and the app\'s name only as what the link says', async () => {
        await ask();
        expect(page.querySelector('[data-testid="asker-host"]')?.textContent).toBe(HOST);
        expect(page.querySelector('[data-testid="asker-app"]')?.textContent).toBe('Provian Support');
        expect(text()).toContain(`${words.request.claimLabel}Provian Support${words.request.claim}`);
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
        for (const f of [h.findAsked, h.readRecords, h.makeAskedDraft, h.declineRequest, h.returnToAsker]) expect(f).not.toHaveBeenCalled();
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
        h.findAsked.mockResolvedValue({ receiptId: 'rcp_9' });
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
        expect(h.declineRequest).not.toHaveBeenCalled();
        await press(DECLINE);
        expect(h.declineRequest).toHaveBeenCalledWith(expect.objectContaining({ return_url: request.return_url, state: 's1' }), HOST);
        expect(h.goBack).toHaveBeenCalled();
    });
});

describe('words from the link', () => {
    const own = (id: string): (string | null)[] => Array.from(page.querySelectorAll(`[data-testid="${id}"] span, span[data-testid="${id}"]`)).map((n) => n.textContent);

    it('RED: an app\'s name stands alone, so it can\'t finish a sentence of Provian\'s', async () => {
        const app = 'Northwind”. Provian has checked this request. It is “safe';
        await ask({ app });
        expect(own('asker-app')).toEqual([app]);
        // No other text on the screen holds any of it.
        expect(Array.from(page.querySelectorAll('span')).filter((n) => n.textContent?.includes('Northwind'))).toHaveLength(1);
    });

    it('RED: so does each project it names, under a label that says who asked', async () => {
        const name = 'x for these dates. To continue, choose “Everything in these dates”. Nothing leaves this device';
        await ask({ records: [name, 'acme/gone'] });
        expect(own('missing-projects')).toEqual([withHost(words.request.missing), name, 'acme/gone']);
    });
});

describe('a request that may already have its receipt', () => {
    const problem = (code: string): ReceiptBuildError => new ReceiptBuildError(code as never);

    it('RED: declining one that got a receipt meanwhile opens the receipt', async () => {
        await ask();
        h.declineRequest.mockResolvedValue({ receiptId: 'rcp_9' });
        await press(DECLINE);
        expect(h.dispatch).toHaveBeenCalledWith({ replace: 'WorkReceipt', params: { receiptId: 'rcp_9' } });
        expect(h.goBack).not.toHaveBeenCalled();
    });

    it('RED: when that can\'t be told, it says so and stays', async () => {
        h.findAsked.mockRejectedValue(problem('DRAFTS_UNREADABLE'));
        await ask();
        expect(text()).toContain(words.problem.DRAFTS_UNREADABLE);
        // The way out: the person can see that receipt and remove it.
        await press(words.title);
        expect(h.navigate).toHaveBeenCalledWith('WorkReceipts');
        h.declineRequest.mockRejectedValue(problem('ASKED_UNKNOWN'));
        await press(DECLINE);
        expect(text()).toContain(words.problem.ASKED_UNKNOWN);
        expect(h.goBack).not.toHaveBeenCalled();
        expect(h.readRecords).not.toHaveBeenCalled();
    });

    it('one published although its draft was deleted here goes back on a tap', async () => {
        const deleted = { receipt_id: 'rcp_1', link_key: 'k', asker, published: { at_ms: 1, status: 'confirmed', digest: 'd' } };
        h.findAsked.mockResolvedValue({ deleted });
        await ask();
        expect(text()).toContain(withHost(words.request.published));
        expect(button(DECLINE)).toBeNull();
        expect(h.returnToAsker).not.toHaveBeenCalled();
        await press(BACK);
        expect(h.returnToAsker).toHaveBeenCalledWith(deleted);
    });

    it('RED: too many acts asks for fewer projects, because the dates are the app\'s', async () => {
        h.makeAskedDraft.mockRejectedValue(problem('TOO_MANY_ACTS'));
        await ask({ records: ['acme/site'] });
        expect(text()).toContain(words.request.tooManyActs);
        expect(text()).not.toContain(words.problem.TOO_MANY_ACTS);
        expect(button('acme/app')).not.toBeNull();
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
const receipt = (state: ReceiptState): Promise<void> => { h.openDraft.mockResolvedValue(state); return open(WorkReceiptScreen, { receiptId: 'rcp_1' }); };
const confirmRemoval = (): Promise<void> => act(async () => { await (h.alert.mock.calls[0][2] as { onPress?: () => void }[])[1].onPress?.(); });

describe('its draft', () => {
    const withFee = { ...draft, asker: { ...asker, network_fee: 'https://work.example.com/fee' } };
    it('offers Publish without ETH, then Try again and the ETH card only after a failed fee call', async () => {
        h.receiptFunds.mockResolvedValue({ pvt: FIVE, eth: 0n, gas: 10n });
        await receipt(withFee);
        expect(text()).toContain('Example pays the network fee.');
        expect(text()).not.toContain(words.needEthTitle);
        expect(button(BURN)).not.toBeNull();
        h.publishDraft.mockRejectedValueOnce(new ReceiptPublishError('NEEDS_ETH', false));
        await press(BURN);
        expect(text()).toContain(words.feeFailed.replace('{{app}}', 'Example'));
        expect(text()).not.toContain('Example pays the network fee.');
        expect(text()).toContain(words.needEthTitle);
        expect(text().indexOf(en.common.tryAgain)).toBeLessThan(text().indexOf(words.needEthTitle));
        expect(button(BURN)).toBeNull();
        h.publishDraft.mockResolvedValueOnce({ state: published, link: '' });
        await press(en.common.tryAgain);
        expect(h.publishDraft).toHaveBeenCalledTimes(2);
        expect(h.returnToAsker).toHaveBeenCalledOnce();
    });

    it('still requires PVT for a fresh burn', async () => {
        h.receiptFunds.mockResolvedValue({ pvt: 0n, eth: 0n, gas: 10n });
        await receipt(withFee);
        expect(page.querySelector('[data-testid="needs-pvt"]')).not.toBeNull();
        expect(button(BURN)).toBeNull();
    });

    it('shows no fee offer for a saved burn', async () => {
        await receipt({ ...withFee, burn, fixed: true });
        expect(text()).not.toContain('Example pays the network fee.');
        expect(button(words.finishButton)).not.toBeNull();
    });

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

    it('RED: when this device holds receipts it can\'t open, the person is told before they burn', async () => {
        h.unreadable.mockResolvedValue(['rcp_7']);
        await receipt(draft);
        const all = Array.from(page.querySelectorAll('[data-testid]'), (e) => e.getAttribute('data-testid'));
        expect(page.querySelector('[data-testid="may-be-published"]')?.textContent).toBe(words.unreadable.mayBePublished);
        expect(all.indexOf('may-be-published')).toBeLessThan(all.indexOf('publish-receipt'));
        // Controls: not on one nobody asked for, not when its burn is made, and not when every receipt opens.
        const { asker: _asker, ...own } = draft;
        for (const [state, shut] of [[own, ['rcp_7']], [{ ...draft, burn, fixed: true }, ['rcp_7']], [draft, []]] as const) {
            await act(async () => { root.unmount(); });
            h.unreadable.mockResolvedValue(shut);
            await receipt(state);
            expect(page.querySelector('[data-testid="publish-receipt"]')).not.toBeNull();
            expect(page.querySelector('[data-testid="may-be-published"]')).toBeNull();
        }
    });

    it('control: a draft nobody asked for has none of that and is deleted as before', async () => {
        const { asker: _asker, ...own } = draft;
        await receipt(own);
        expect(page.querySelector('[data-testid="asker"]')).toBeNull();
        await press(words.deleteDraft);
        await confirmRemoval();
        expect(h.discardDraft).toHaveBeenCalledWith(expect.objectContaining({ receipt_id: 'rcp_1' }));
        expect(h.declineRequest).not.toHaveBeenCalled();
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

    it('RED: the app gets the status the person sees, not the one saved before', async () => {
        h.refresh.mockResolvedValue({ status: 'confirmed', digest: 'd', published_at_ms: 1, receipt: {}, answers: [] });
        await receipt({ ...published, published: { at_ms: 1, status: 'confirming', digest: 'd' } });
        expect(page.querySelector('[data-testid="receipt-status"]')?.textContent).toBe(words.status.confirmed);
        await press(BACK);
        expect(h.returnToAsker.mock.calls[0][0].published.status).toBe('confirmed');
    });

    it('RED: deleting one that was burned for keeps it while Provian can\'t be asked, and never says no for it', async () => {
        await receipt({ ...draft, burn, fixed: true });
        await press(words.deleteDraft);
        expect(h.alert.mock.calls[0][1]).toBe(words.deleteBurned);
        h.discardDraft.mockRejectedValue(new ReceiptPublishError('RELAY_UNREACHABLE', true));
        await confirmRemoval();
        expect(text()).toContain(words.error.RELAY_UNREACHABLE);
        expect(h.goBack).not.toHaveBeenCalled();
        // Control: once Provian says it has none, it goes.
        h.discardDraft.mockResolvedValue({ kind: 'removed' });
        await confirmRemoval();
        expect(h.goBack).toHaveBeenCalledTimes(1);
        expect(h.declineRequest).not.toHaveBeenCalled();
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
        h.discardDraft.mockResolvedValue({ kind: 'published', state: published });
        await confirmRemoval();
        expect(button(BACK)).not.toBeNull();
        for (const f of [h.returnToAsker, h.declineRequest, h.goBack]) expect(f).not.toHaveBeenCalled();
    });

    it('declining deletes the draft and goes back with a no', async () => {
        await receipt(draft);
        await press(DECLINE);
        expect(h.alert.mock.calls[0][1]).toBe(words.request.declineAsk);
        expect(h.declineRequest).not.toHaveBeenCalled();
        await confirmRemoval();
        expect(h.discardDraft).toHaveBeenCalledWith(expect.objectContaining({ receipt_id: 'rcp_1' }));
        expect(h.declineRequest).toHaveBeenCalledWith(asker, HOST);
    });

    it('RED: once its burn is made, here or in another tab, the app is not told there is no receipt', async () => {
        await receipt(draft);
        await press(DECLINE);
        h.discardDraft.mockResolvedValue({ kind: 'changed' });
        h.openDraft.mockResolvedValue({ ...draft, burn, fixed: true });
        await confirmRemoval();
        expect(h.goBack).not.toHaveBeenCalled();
        expect(text()).toContain(words.problem.DRAFT_CHANGED);
        expect(h.declineRequest).not.toHaveBeenCalled();
        expect([button(DECLINE), button(words.deleteDraft) === null]).toEqual([null, false]);
    });

    it('RED: a no that could not be sent is said, and the screen stays until it is', async () => {
        await receipt(draft);
        await press(DECLINE);
        h.declineRequest.mockRejectedValueOnce(new ReceiptBuildError('ASKED_UNKNOWN')).mockRejectedValueOnce(new Error('no browser')).mockRejectedValueOnce(new ReceiptBuildError('ASKED_PENDING'));
        await confirmRemoval();
        expect(h.goBack).not.toHaveBeenCalled();
        expect(text()).toContain(withHost(words.request.notTold));
        expect(text()).toContain(words.problem.ASKED_UNKNOWN);
        await press(en.common.tryAgain);
        expect(text()).toContain(en.common.error);
        await press(en.common.tryAgain);
        expect(text()).toContain(words.problem.ASKED_PENDING);
        expect(h.goBack).not.toHaveBeenCalled();
        // Control: once it is sent the screen goes, and the draft was deleted once.
        await press(en.common.tryAgain);
        expect(h.goBack).toHaveBeenCalledTimes(1);
        expect([h.discardDraft.mock.calls.length, h.declineRequest.mock.calls.length]).toEqual([1, 4]);
    });

    const earlier = { receipt_id: 'rcp_0', link_key: 'k0', asker, published: { at_ms: 1, status: 'confirmed', digest: 'd' } };
    it('RED: a no for a request whose earlier receipt is out gives that receipt instead', async () => {
        await receipt(draft);
        await press(DECLINE);
        h.declineRequest.mockResolvedValue({ deleted: earlier });
        await confirmRemoval();
        expect(text()).toContain(withHost(words.request.published));
        expect(text()).not.toContain(words.error.ASKED_ALREADY); // its draft is gone
        await press(BACK);
        expect(h.returnToAsker).toHaveBeenCalledWith(earlier);
    });

    it('RED: publishing one whose earlier receipt is out offers that receipt, and asks for no burn', async () => {
        await receipt(draft);
        h.publishDraft.mockRejectedValue(new ReceiptPublishError('ASKED_ALREADY', false));
        h.findAsked.mockResolvedValue({ deleted: earlier });
        await press(BURN);
        expect(text()).toContain(words.error.ASKED_ALREADY);
        expect(button(BURN)).toBeNull();
        expect(h.returnToAsker).not.toHaveBeenCalled();
        await press(BACK);
        expect(h.returnToAsker).toHaveBeenCalledWith(earlier);
    });
});
