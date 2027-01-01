// @vitest-environment happy-dom
/** What a link to an agent's halt control shows its owner, everyone else, and someone the relay can't answer. */
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../i18n/locales/en.json';

const h = vi.hoisted(() => ({
    a: { current: '' }, dispatch: vi.fn(), goBack: vi.fn(), fetch: vi.fn(), linked: vi.fn(), sendOwnerHalt: vi.fn(), signOwnerHalt: vi.fn(), biometric: vi.fn(), alert: vi.fn(),
}));
vi.mock('react-native', async () => {
    const { createElement } = await import('react');
    const box = (tag: string) => ({ children }: { children?: unknown }) => createElement(tag, null, children as never);
    return { View: box('div'), Text: box('span'), ActivityIndicator: box('i'), Alert: { alert: h.alert }, StyleSheet: { create: (s: unknown) => s } };
});
vi.mock('react-i18next', () => {
    const t = (key: string, values: Record<string, unknown> = {}): string =>
        String(key.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], en) ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name]));
    return { useTranslation: () => ({ t }) };
});
vi.mock('@react-navigation/native', () => {
    const navigation = { goBack: h.goBack, dispatch: h.dispatch };
    return { useNavigation: () => navigation, useRoute: () => ({ params: { a: h.a.current } }), StackActions: { replace: (name: string, params: unknown) => ({ replace: name, params }) } };
});
vi.mock('../../components/ScreenActions', async () => {
    const { createElement } = await import('react');
    const button = ({ label, onPress }: { label: string; onPress: () => void }) => createElement('button', { onClick: onPress, 'aria-label': label }, label);
    return { PrimaryAction: button, SecondaryAction: button };
});
vi.mock('../Receipts/receiptStyles', async () => {
    const { createElement } = await import('react');
    return { ReceiptFrame: ({ children }: { children: unknown }) => createElement('main', null, children as never), receiptStyles: {} };
});
vi.mock('../../core/security/biometricAction', () => ({ withBiometricAction: h.biometric }));
vi.mock('../../core/agents/ownerHalt', () => ({ signOwnerHalt: h.signOwnerHalt }));
vi.mock('../../services/RelayAPIService', () => ({
    default: { getLinkedAgents: h.linked, sendOwnerHalt: h.sendOwnerHalt },
}));
vi.mock('../../core/network/apiFetch', () => ({ apiFetch: h.fetch }));
vi.mock('../../core/relay/DevHostDiscovery', () => ({ resolveRelayBaseUrl: () => 'https://relay.test' }));

import AgentHaltLinkScreen from './AgentHaltLinkScreen';

const ATLAS = 'wallet_aw_6c5e74b0-5202-414a-96d6-818d0a126ac5';
const OTHER = 'wallet_aw_11111111-2222-4333-8444-555555555555';
const words = en.agentHaltLink;
const say = (text: string): string => text.replace('{{agent}}', h.a.current);
const agent = (wallet_id: string, over: object = {}) => ({ wallet_id, agent_id: 'atlas', display_name: 'Atlas', owner_halted: false, ...over });
const named = (status: number, body: object) => ({ ok: status < 300, status, json: async () => body });
const CLAIMED = named(200, { name: 'Atlas', name_normalized: 'atlas', agent_id: 'atlas', wallet_id: ATLAS });
/** The agent's page, with the hostname the link named. A wallet id is no hostname, and is not passed on. */
const agentPage = (host?: string) => ({ replace: 'AgentDetail', params: { agentId: 'atlas', agentWalletId: ATLAS, ...(host === undefined ? {} : { haltLinkHost: host }) } });

interface Root { render(node: React.ReactNode): void; unmount(): void }
const { createRoot } = await vi.importActual<{ createRoot(at: Element): Root }>('react-dom/client');
let root: Root;
let page: HTMLElement;
const text = (): string => page.textContent ?? '';
const press = (label: string): Promise<void> => act(async () => { page.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)?.click(); });
async function open(a: string): Promise<void> {
    h.a.current = a;
    page = document.createElement('div');
    root = createRoot(page);
    await act(async () => { root.render(React.createElement(AgentHaltLinkScreen)); });
}

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.values(h).forEach((f) => { if ('mockReset' in f) f.mockReset(); });
    h.fetch.mockResolvedValue(CLAIMED);
    h.linked.mockResolvedValue({ linked_agents: [agent(OTHER, { agent_id: 'other' }), agent(ATLAS)] });
});
afterEach(async () => {
    // Whatever the link named and whoever opened it, nothing was halted, lifted, signed or asked for.
    for (const f of [h.sendOwnerHalt, h.signOwnerHalt, h.biometric, h.alert]) expect(f).not.toHaveBeenCalled();
    await act(async () => { root.unmount(); });
});

describe('a link to an agent\'s halt control', () => {
    it.each(['atlas.provian.ai', 'aw-6c5e74b0-5202-414a-96d6-818d0a126ac5.provian.ai', ATLAS])('takes the owner to the agent\'s own page: %s', async (a) => {
        await open(a);
        expect(h.dispatch.mock.calls).toEqual([[agentPage(a === ATLAS ? undefined : a)]]);
        expect(h.linked).toHaveBeenCalledWith({ throwOnError: true });
        // Only a name needs looking up, on the public route, with no account credential.
        expect(h.fetch.mock.calls).toEqual(a === 'atlas.provian.ai' ? [[expect.stringMatching(/^https:\/\/relay\.test\/v1\/names\/atlas\?_=\d+$/), { method: 'GET', cache: 'no-store' }]] : []);
    });

    it('opens the page of a halted agent too, without saying which way to go', async () => {
        h.linked.mockResolvedValue({ linked_agents: [agent(ATLAS, { owner_halted: true })] });
        await open(ATLAS);
        expect(h.dispatch.mock.calls).toEqual([[agentPage()]]);
    });

    it('RED: two agents that chose the same id are told apart by wallet', async () => {
        h.linked.mockResolvedValue({ linked_agents: [agent(OTHER), agent(ATLAS)] });
        await open(ATLAS);
        expect(h.dispatch).toHaveBeenCalledWith(agentPage());
    });

    it.each(['atlas.provian.ai', 'aw-6c5e74b0-5202-414a-96d6-818d0a126ac5.provian.ai', ATLAS])('RED: tells anyone else that only the owner can, and names the agent asked for: %s', async (a) => {
        h.linked.mockResolvedValue({ linked_agents: [agent(OTHER)] });
        await open(a);
        expect(text()).toContain(words.notOwnerTitle);
        expect(text()).toContain(say(words.notOwner));
        expect(h.dispatch).not.toHaveBeenCalled();
        await press(en.common.close);
        expect(h.goBack).toHaveBeenCalledTimes(1);
    });

    it('a name no agent has claimed is nobody\'s, which is not the same as somebody else\'s', async () => {
        h.fetch.mockResolvedValue(named(404, { error: 'name not claimed' }));
        await open('nobody.provian.ai');
        expect(text()).toContain(say(words.noAgent));
        expect(h.linked).not.toHaveBeenCalled();
    });

    it.each([
        ['the list of your agents', 'atlas.provian.ai', () => h.linked.mockRejectedValueOnce(new Error('Network request failed'))],
        ['the name', 'atlas.provian.ai', () => h.fetch.mockRejectedValueOnce(new Error('Network request failed'))],
        ['the name (503)', 'atlas.provian.ai', () => h.fetch.mockResolvedValueOnce(named(503, { error: 'x' }))],
        ['the name (a 404 from something else)', 'atlas.provian.ai', () => h.fetch.mockResolvedValueOnce(named(404, { error: 'not_found' }))],
        ['the name (another name\'s answer)', 'atlas.provian.ai', () => h.fetch.mockResolvedValueOnce(named(200, { name_normalized: 'other', wallet_id: ATLAS }))],
        ['whether it is halted', ATLAS, () => h.linked.mockResolvedValueOnce({ linked_agents: [agent(ATLAS, { owner_halted: null })] })],
    ])('RED: when the relay can\'t say %s, nobody is told the agent isn\'t theirs, and trying again works', async (_what, a, fail) => {
        fail();
        await open(a);
        expect(text()).toContain(say(words.unknown));
        expect(text()).not.toContain(words.notOwnerTitle);
        expect(h.dispatch).not.toHaveBeenCalled();
        await press(en.common.tryAgain);
        expect(h.dispatch.mock.calls).toEqual([[agentPage(a === ATLAS ? undefined : a)]]);
    });

    it.each(['', 'atlas', 'evil.example', `${ATLAS}&action=halt`])('RED: a link that names no agent is refused and asks the relay nothing: %s', async (a) => {
        await open(a);
        expect(text()).toContain(words.refused);
        for (const f of [h.fetch, h.linked, h.dispatch]) expect(f).not.toHaveBeenCalled();
        await press(en.common.close);
        expect(h.goBack).toHaveBeenCalledTimes(1);
    });

    it('another link over this one starts over with that agent', async () => {
        h.linked.mockResolvedValue({ linked_agents: [agent(OTHER)] });
        await open(ATLAS);
        h.a.current = 'atlas.provian.ai';
        await act(async () => { root.render(React.createElement(AgentHaltLinkScreen)); });
        expect(text()).toContain(say(words.notOwner));
        expect(h.fetch).toHaveBeenCalledTimes(1);
    });

    it('RED: an answer that comes after the person left takes them nowhere', async () => {
        let answer: (v: unknown) => void = () => undefined;
        h.linked.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
        await open(ATLAS);
        expect(text()).toContain(say(words.checking));
        await act(async () => { root.render(null); });
        await act(async () => { answer({ linked_agents: [agent(ATLAS)] }); });
        expect(h.dispatch).not.toHaveBeenCalled();
    });
});
