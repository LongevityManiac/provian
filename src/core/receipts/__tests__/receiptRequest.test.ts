/** A receipt another app asked for: what goes on it, who it goes back to, and that one request makes one receipt. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ files: null as unknown, open: vi.fn(), assign: vi.fn(), os: { OS: 'web' } }));
vi.mock('react-native', () => ({ Platform: h.os, Linking: { openURL: h.open } }));
for (const path of [
    '../../protocol/builder-code', '../../security/ActionWallet', '../../security/biometricAction', '../../meter/phoneMeterRuntime', '../../meter/meterTransport', '../../relay/DevHostDiscovery',
    '../../chains/evm/config', '../../protocol/runtime', '../../wallet/SeedManager', '../../wallet/TransactionService', '../../../services/RelayAPIService', '../../../store/walletStore', '../../../i18n/translate',
]) vi.doMock(path, () => ({
    PVT9_TOKEN: { chainId: 8453 }, default: { getUserId: async () => 'user_1' }, useWalletStore: { getState: () => ({ address: ADDRESS }) },
    resolveRelayBaseUrl: () => '', createRelayMeterTransport: () => ({}), translate: (_: string, text: string) => text,
    isBaseChainId: () => true, builderCodeGas: () => 0n, ActionWallet: class {}, withBiometricAction: vi.fn(), getPhoneMeter: vi.fn(), currentProtocolDeployment: vi.fn(),
}));
vi.doMock('../receiptStore', async (original) => ({ ...await original<typeof import('../receiptStore')>(), receiptStore: () => store }));
vi.doMock('../receiptPublish', async (original) => ({ ...await original<typeof import('../receiptPublish')>(), adoptFreeBurn: async (s: unknown) => s }));

import { receiptPrivateAad, receiptShapeError } from '../../meter/receipt-wire';
import { readReceiptReturn, type ReceiptLinkRequest } from '../../meter/receipt-request';
import { draftReceipt, lineOf, matchProjects, openReceiptText, sealDraft, type ReceiptState } from '../receiptBuild';
import { ReceiptStore } from '../receiptStore';
import { memoryFiles, NOW, person, REPO, START, USER, WINDOW } from './receiptTestkit';

const ADDRESS = `0x${'ab'.repeat(20)}`;
const HOST = 'work.example.com';
const request: ReceiptLinkRequest = {
    v: 1, app: 'Example', return_url: `https://${HOST}/back`, state: 'inv-7', from_ms: WINDOW.fromMs, to_ms: NOW + 1_000,
    title: ' December ', client: 'Dana Ltd', project: '  ',
    figures: [{ from_ms: START, to_ms: NOW + 1_000, measures: { active_ms: 60_000, commits: 3 } }], notes: [' Both parts done. '],
};
let store = new ReceiptStore(memoryFiles());
const runtime = await import('../receiptRuntime');
const collected = await (await person()).collect();
const draft = (records?: readonly string[], over: Partial<ReceiptLinkRequest> = {}): ReceiptState => draftReceipt({
    collected, request: { fromMs: request.from_ms, toMs: request.to_ms, asked: { request: { ...request, ...over }, host: HOST, ...(records !== undefined ? { records } : {}) } },
    address: ADDRESS, actorId: USER, open: null, now: NOW,
});
const kinds = (s: ReceiptState): string[] => s.lines.map((l) => l.kind);

beforeEach(() => {
    store = new ReceiptStore(memoryFiles());
    h.os.OS = 'web';
    h.assign.mockReset();
    h.open.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('window', { location: { assign: h.assign } });
});

describe('the draft', () => {
    it('takes everything in the dates, then the figures and notes the app brought, each marked as brought', () => {
        const s = draft();
        expect(kinds(s)).toEqual(['work', 'work', 'measure', 'measure', 'note']);
        expect(s.lines.map((l) => l.asked ?? false)).toEqual([false, false, false, true, true]);
        expect(s.lines[3]).toMatchObject({ measures: { active_ms: 60_000, commits: 3 }, to_ms: NOW }); // nothing reaches past now
        expect(s.names).toEqual({ title: 'December', client: 'Dana Ltd' });
        expect(s.asker).toEqual({ app: 'Example', host: HOST, return_url: request.return_url, state: 'inv-7' });
    });

    it('the published receipt says nothing of who asked, and its names stay sealed', () => {
        const s = draft();
        const receipt = sealDraft(s);
        expect(receiptShapeError(receipt)).toBeNull();
        const sent = JSON.stringify(receipt);
        for (const text of [HOST, 'inv-7', 'asked', 'Example', 'Dana', 'December', 'Both parts']) expect(sent).not.toContain(text);
        expect(lineOf(s.lines[3], 4, s.acts)).toMatchObject({ kind: 'measure', witness: 'recorder' });
        expect(lineOf(s.lines[4], 5, s.acts)).toMatchObject({ kind: 'note', witness: 'owner' });
        // Control: with the link key, its names and notes are there.
        expect(JSON.stringify(openReceiptText(s.link_key, receiptPrivateAad(s.receipt_id), receipt.private))).toContain('Both parts done.');
    });

    it('RED: only the chosen projects\' work is on it, and with none chosen only what the app brought', () => {
        expect(kinds(draft([REPO]))).toEqual(['work', 'measure', 'note']);
        expect(draft([REPO]).scope.kind).toBe('project');
        expect(draft([REPO]).asker?.records).toEqual([REPO]);
        expect(kinds(draft([]))).toEqual(['measure', 'note']);
        expect(draft([]).acts).toEqual([]);
        expect(kinds(draft(['someone/else'], { figures: [], notes: [] }))).toEqual([]);
    });

    it('matches project names exactly first, then in other capitals, and says which it can\'t find', () => {
        const names = ['Acme/Site', 'acme/site', 'acme/app'];
        expect(matchProjects(names, ['acme/site'])).toEqual({ matched: ['acme/site'], unmatched: [] });
        expect(matchProjects(names, ['ACME/APP', 'acme/ap', ' acme/app'])).toEqual({ matched: ['acme/app'], unmatched: ['acme/ap'] });
        expect(matchProjects(names, ['ACME/SITE']).matched).toEqual(['Acme/Site', 'acme/site']);
        expect(matchProjects([], [])).toEqual({ matched: [], unmatched: [] });
    });
});

describe('one request, one receipt', () => {
    it('RED: asking again, also from two tabs at once, gives the same draft', async () => {
        const [a, b] = await Promise.all([runtime.makeAskedDraft(collected, request, HOST, undefined), runtime.makeAskedDraft(collected, request, HOST, [REPO])]);
        expect(a.receiptId).toMatch(/^rcp_/);
        expect(b.receiptId).toBe(a.receiptId);
        expect(await store.list(ADDRESS)).toHaveLength(1);
        // Control: another state, or the same state from another host, is another request.
        const c = await runtime.makeAskedDraft(collected, { ...request, state: 'inv-8' }, HOST, undefined);
        const d = await runtime.makeAskedDraft(collected, { ...request, return_url: 'https://other.example/' }, 'other.example', undefined);
        expect(new Set([a.receiptId, c.receiptId, d.receiptId]).size).toBe(3);
    });

    it('RED: a later request with the same state can\'t change where a draft goes back to', async () => {
        const first = await runtime.makeAskedDraft(collected, request, HOST, undefined);
        await runtime.makeAskedDraft(collected, { ...request, return_url: `https://${HOST}/elsewhere`, client: 'Someone else' }, HOST, undefined);
        const kept = await store.load(first.receiptId ?? '');
        expect([kept?.asker?.return_url, kept?.names.client]).toEqual([request.return_url, 'Dana Ltd']);
    });

    it('finds a published one, and passes over one that can never be published', async () => {
        const s = draft();
        await store.save(s);
        expect(await store.findAsked(ADDRESS, { host: HOST, state: 'inv-7' })).toBe(s.receipt_id);
        expect(await store.findAsked(`0x${'cd'.repeat(20)}`, { host: HOST, state: 'inv-7' })).toBeNull();
        await store.save({ ...s, burn: { tx_hash: `0x${'1'.repeat(64)}`, amount_atomic: '5' }, fixed: true, burn_free: true }, true);
        expect(await store.findAsked(ADDRESS, { host: HOST, state: 'inv-7' })).toBeNull();
    });

    it('a request with nothing to put on a receipt keeps no draft', async () => {
        const empty = await runtime.makeAskedDraft(collected, { ...request, figures: [], notes: [] }, HOST, []);
        expect(empty.receiptId).toBeNull();
        expect(await store.list(ADDRESS)).toEqual([]);
    });
});

describe('going back', () => {
    const published = (s: ReceiptState): ReceiptState => ({ ...s, published: { at_ms: NOW, status: 'confirming', digest: 'd' } });
    it('opens the app\'s own address with the receipt, on the web and on a phone', async () => {
        const s = published(draft([REPO]));
        await runtime.returnToAsker(s);
        h.os.OS = 'ios';
        await runtime.returnToAsker(s);
        const url = h.assign.mock.calls[0][0] as string;
        expect(h.open).toHaveBeenCalledWith(url);
        expect(readReceiptReturn(url, 'inv-7')).toEqual({ status: 'confirming', receipt_id: s.receipt_id, link_key: s.link_key, records: [REPO] });
        await runtime.declineAsker(request);
        expect(h.open).toHaveBeenLastCalledWith(`${request.return_url}?state=inv-7&error=declined`);
    });

    it('RED: an unpublished draft, or one nobody asked for, goes nowhere', async () => {
        await expect(runtime.returnToAsker(draft())).rejects.toThrow('receipt_not_ready_to_return');
        const { asker: _asker, ...own } = published(draft());
        await expect(runtime.returnToAsker(own)).rejects.toThrow('receipt_not_ready_to_return');
        expect(h.assign).not.toHaveBeenCalled();
    });
});
