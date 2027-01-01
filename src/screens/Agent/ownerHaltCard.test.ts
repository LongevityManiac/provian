// @vitest-environment happy-dom
/** What the owner is asked before a halt is signed, and what they are told when its answer does not come. */
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../i18n/locales/en.json';

const h = vi.hoisted(() => ({ send: vi.fn(), sign: vi.fn(), approve: vi.fn(), alert: vi.fn() }));
vi.mock('react-native', async () => {
    const { createElement } = await import('react');
    const box = (tag: string) => ({ children }: { children?: unknown }) => createElement(tag, null, children as never);
    return { View: box('div'), Text: box('span'), Alert: { alert: h.alert }, StyleSheet: { create: (s: unknown) => s } };
});
vi.mock('react-i18next', () => {
    const t = (key: string, values: Record<string, unknown> = {}): string =>
        String(key.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], en) ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name]));
    return { useTranslation: () => ({ t }) };
});
vi.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
vi.mock('../../components/ScreenActions', async () => {
    const { createElement } = await import('react');
    return { ActionTouchable: ({ onPress, children }: { onPress: () => void; children: unknown }) => createElement('button', { onClick: onPress }, children as never) };
});
vi.mock('../../core/security/ActionWallet', () => ({}));
vi.mock('../../core/wallet/SeedManager', () => ({}));
vi.mock('../../core/security/biometricAction', () => ({ withBiometricAction: h.approve }));
vi.mock('../../core/agents/ownerHalt', async (original) => ({ ...await original<typeof import('../../core/agents/ownerHalt')>(), signOwnerHalt: h.sign }));
vi.mock('../../services/RelayAPIService', () => ({ default: { sendOwnerHalt: h.send } }));

import OwnerHaltCard from './OwnerHaltCard';

const words = en.agentDetail;
const say = (text: string): string => text.replaceAll('{{agent}}', 'Atlas');
interface Root { render(node: React.ReactNode): void; unmount(): void }
const { createRoot } = await vi.importActual<{ createRoot(at: Element): Root }>('react-dom/client');
let root: Root;
let page: HTMLElement;

async function open(linkHost?: string): Promise<void> {
    page = document.createElement('div');
    root = createRoot(page);
    await act(async () => { root.render(React.createElement(OwnerHaltCard, { walletId: 'wallet_aw_1', agentName: 'Atlas', halted: false, linkHost })); });
    await act(async () => { page.querySelector('button')?.click(); });
}
const confirm = (): Promise<void> => act(async () => { (h.alert.mock.calls[0][2] as { onPress?: () => void }[])[1].onPress?.(); });
const told = (): unknown[] | undefined => h.alert.mock.calls[1];

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    for (const f of Object.values(h)) f.mockReset();
    h.approve.mockImplementation(async (_reason: string, run: (a: unknown) => Promise<unknown>) => run({}));
    h.sign.mockResolvedValue({});
    h.send.mockResolvedValue({ ok: true, halted: true });
});
afterEach(async () => { await act(async () => { root.unmount(); }); });

describe('before a halt is signed', () => {
    it('RED: the person sees the hostname their link named, beside the name the agent gave itself', async () => {
        await open('atlas.provian.ai');
        expect(h.alert.mock.calls[0].slice(0, 2)).toEqual([
            say(words.haltConfirmTitle), `${words.haltFromLink.replace('{{host}}', 'atlas.provian.ai')}\n\n${say(words.haltConfirmBody)}`,
        ]);
        expect(h.sign).not.toHaveBeenCalled();
    });

    it('control: with no link there is no hostname, and the halt is shown once it took effect', async () => {
        await open();
        expect(h.alert.mock.calls[0][1]).toBe(say(words.haltConfirmBody));
        await confirm();
        expect(page.textContent).toContain(words.haltedTitle);
        expect(told()).toBeUndefined();
    });
});

describe('when a halt is not confirmed', () => {
    it.each(['network_error', 'http_502', 'halt_unavailable', 'http_200'])('RED: a request that may have arrived is never said to have changed nothing: %s', async (error) => {
        h.send.mockResolvedValue({ ok: false, error });
        await open();
        await confirm();
        expect(told()).toEqual([words.haltUnknownTitle, say(words.haltUnknown)]);
        expect(JSON.stringify(told())).not.toMatch(/nothing changed/i);
    });

    it('RED: nor is one whose sending broke off', async () => {
        h.send.mockRejectedValue(new Error('x'));
        await open();
        await confirm();
        expect(told()).toEqual([words.haltUnknownTitle, say(words.haltUnknown)]);
    });

    it('control: one that was refused or never sent changed nothing, and says so', async () => {
        for (const [error, body] of [['not_the_owner', words.haltTryAgain], ['signature_expired', words.haltClock]]) {
            h.alert.mockReset();
            h.send.mockResolvedValue({ ok: false, error });
            await open();
            await confirm();
            expect(told()).toEqual([words.haltFailed, body]);
            await act(async () => { root.unmount(); });
        }
        h.alert.mockReset();
        h.send.mockReset();
        h.approve.mockRejectedValue(new Error('cancelled'));
        await open();
        await confirm();
        expect(told()).toEqual([words.haltFailed, words.haltTryAgain]);
        expect(h.send).not.toHaveBeenCalled();
    });
});
