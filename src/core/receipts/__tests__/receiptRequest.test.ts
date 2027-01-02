/** A receipt another app asked for: what goes on it, who it goes back to, and that one request makes one receipt. */
import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ files: null as unknown, open: vi.fn(), assign: vi.fn(), fetch: vi.fn(), mined: vi.fn(), os: { OS: 'web' } }));
vi.mock('react-native', () => ({ Platform: h.os, Linking: { openURL: h.open } }));
for (const path of [
    '../../protocol/builder-code', '../../security/ActionWallet', '../../security/biometricAction', '../../meter/phoneMeterRuntime', '../../meter/meterTransport', '../../relay/DevHostDiscovery',
    '../../chains/evm/config', '../../protocol/runtime', '../../wallet/SeedManager', '../../wallet/TransactionService', '../../../services/RelayAPIService', '../../../store/walletStore', '../../../i18n/translate',
]) vi.doMock(path, () => ({
    PVT9_TOKEN: { chainId: 8453 }, default: { getUserId: async () => 'user_1', providerFor: () => ({ getTransactionReceipt: h.mined, getTransaction: async () => null }) }, useWalletStore: { getState: () => ({ address: ADDRESS }) },
    resolveRelayBaseUrl: () => '', createRelayMeterTransport: () => ({}), translate: (_: string, text: string) => text,
    isBaseChainId: () => true, builderCodeGas: () => 0n, ActionWallet: class {}, withBiometricAction: vi.fn(), getPhoneMeter: vi.fn(), currentProtocolDeployment: vi.fn(),
}));
vi.doMock('../receiptStore', async (original) => ({ ...await original<typeof import('../receiptStore')>(), receiptStore: () => store }));
vi.doMock('../receiptPublish', async (original) => ({ ...await original<typeof import('../receiptPublish')>(), adoptFreeBurn: async (s: unknown) => s }));

import { receiptDigestOf, receiptPrivateAad, receiptShapeError } from '../../meter/receipt-wire';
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
let files = memoryFiles();
let store = new ReceiptStore(files);
const runtime = await import('../receiptRuntime');
const collected = await (await person()).collect();
const draft = (records?: readonly string[], over: Partial<ReceiptLinkRequest> = {}): ReceiptState => draftReceipt({
    collected, request: { fromMs: request.from_ms, toMs: request.to_ms, asked: { request: { ...request, ...over }, host: HOST, ...(records !== undefined ? { records } : {}) } },
    address: ADDRESS, actorId: USER, open: null, now: NOW,
});
const idOf = ({ made }: Awaited<ReturnType<typeof runtime.makeAskedDraft>>): string | null => (made !== null && 'receiptId' in made ? made.receiptId : null);
const kinds = (s: ReceiptState): string[] => s.lines.map((l) => l.kind);

beforeEach(() => {
    files = memoryFiles();
    store = new ReceiptStore(files);
    vi.stubGlobal('fetch', h.fetch.mockReset().mockRejectedValue(new Error('offline')));
    h.mined.mockReset().mockResolvedValue({ status: 1 });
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
        expect(idOf(a)).toMatch(/^rcp_/);
        expect(idOf(b)).toBe(idOf(a));
        expect(await store.list(ADDRESS)).toHaveLength(1);
        // Control: another state, or the same state from another host, is another request.
        const c = await runtime.makeAskedDraft(collected, { ...request, state: 'inv-8' }, HOST, undefined);
        const d = await runtime.makeAskedDraft(collected, { ...request, return_url: 'https://other.example/' }, 'other.example', undefined);
        expect(new Set([a, c, d].map(idOf)).size).toBe(3);
    });

    it('keeps the first fee URL with the encrypted draft for that state', async () => {
        const network_fee = `https://${HOST}/fee`;
        const first = await runtime.makeAskedDraft(collected, { ...request, network_fee }, HOST, undefined);
        await runtime.makeAskedDraft(collected, { ...request, network_fee: `https://${HOST}/other` }, HOST, undefined);
        const kept = await store.load(idOf(first) ?? '');
        expect(kept?.asker).toMatchObject({ network_fee, state: request.state });
        expect([...files.held.values()].join('')).not.toContain(network_fee);
        if (kept === null) throw Error();
        expect(JSON.stringify(sealDraft(kept))).not.toContain(network_fee);
    });

    it('RED: a later request with the same state can\'t change where a draft goes back to', async () => {
        const first = await runtime.makeAskedDraft(collected, request, HOST, undefined);
        await runtime.makeAskedDraft(collected, { ...request, return_url: `https://${HOST}/elsewhere`, client: 'Someone else' }, HOST, undefined);
        const kept = await store.load(idOf(first) ?? '');
        expect([kept?.asker?.return_url, kept?.names.client]).toEqual([request.return_url, 'Dana Ltd']);
    });

    it('finds a published one, and passes over one that can never be published', async () => {
        const s = draft();
        await store.save(s);
        expect(await store.findAsked(ADDRESS, { host: HOST, state: 'inv-7' })).toEqual({ receiptId: s.receipt_id, published: false });
        expect(await store.findAsked(`0x${'cd'.repeat(20)}`, { host: HOST, state: 'inv-7' })).toBeNull();
        await store.save({ ...s, burn: { tx_hash: `0x${'1'.repeat(64)}`, amount_atomic: '5' }, fixed: true, burn_free: true }, true);
        expect(await store.findAsked(ADDRESS, { host: HOST, state: 'inv-7' })).toBeNull();
    });

    it('a request with nothing to put on a receipt keeps no draft', async () => {
        const empty = await runtime.makeAskedDraft(collected, { ...request, figures: [], notes: [] }, HOST, []);
        expect(empty.made).toBeNull();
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

describe('a request that may already have its receipt', () => {
    const asked = { host: HOST, state: 'inv-7' };
    const remove = (s: ReceiptState, at = Date.now()): Promise<void> => store.remove(s.receipt_id, {
        receipt_id: s.receipt_id, address: ADDRESS, link_key: s.link_key, asker: s.asker as NonNullable<ReceiptState['asker']>, deleted_at_ms: at, burn_tx: `0x${'1'.repeat(64)}`,
    });
    const answers = (s: ReceiptState | null): void => {
        const receipt = s === null ? null : sealDraft(s);
        h.fetch.mockImplementation(async () => (receipt === null ? new Response('{"error":"receipt_not_found"}', { status: 404 })
            : new Response(JSON.stringify({ status: 'confirmed', digest: receiptDigestOf(receipt), published_at_ms: 5, receipt }))));
    };
    const spoil = (name: string): void => { files.held.set(name, (files.held.get(name) as string).slice(0, -4)); };

    it('RED: when the saved receipt can\'t be read, no second one is made and no answer is sent', async () => {
        const s = draft();
        await store.save(s);
        spoil(`${s.receipt_id}.summary`);
        // The draft beside it still says what it is.
        expect(await runtime.findAsked(asked)).toEqual({ receiptId: s.receipt_id });
        spoil(`${s.receipt_id}.draft`);
        await expect(runtime.findAsked(asked)).rejects.toMatchObject({ code: 'DRAFTS_UNREADABLE' });
        await expect(runtime.makeAskedDraft(collected, request, HOST, undefined)).rejects.toMatchObject({ code: 'DRAFTS_UNREADABLE' });
        await expect(runtime.declineRequest(request, HOST)).rejects.toMatchObject({ code: 'DRAFTS_UNREADABLE' });
        expect(files.held.size).toBe(2);
        expect(h.assign).not.toHaveBeenCalled();
    });

    it('RED: declining one that got a receipt meanwhile opens the receipt and sends nothing', async () => {
        const s = draft();
        await store.save(s);
        expect(await runtime.declineRequest(request, HOST)).toEqual({ receiptId: s.receipt_id });
        expect(h.assign).not.toHaveBeenCalled();
        // Control: with no receipt the app is told.
        expect(await runtime.declineRequest({ ...request, state: 'inv-8' }, HOST)).toBeNull();
        expect(h.assign).toHaveBeenCalledWith(`${request.return_url}?state=inv-8&error=declined`);
    });

    it('RED: one deleted here but published is given back, and never made or declined again', async () => {
        const s = draft();
        await store.save(s);
        await remove(s);
        // Nobody can say yet whether it is out.
        for (const run of [() => runtime.findAsked(asked), () => runtime.makeAskedDraft(collected, request, HOST, undefined), () => runtime.declineRequest(request, HOST)]) {
            await expect(run()).rejects.toMatchObject({ code: 'ASKED_UNKNOWN' });
        }
        const receipt = sealDraft(s);
        h.fetch.mockImplementation(async () => new Response(JSON.stringify({ status: 'confirmed', digest: receiptDigestOf(receipt), published_at_ms: 5, receipt })));
        const made = await runtime.declineRequest(request, HOST);
        expect(made).toMatchObject({ deleted: { receipt_id: s.receipt_id, link_key: s.link_key, published: { status: 'confirmed' } } });
        expect((await runtime.makeAskedDraft(collected, request, HOST, undefined)).made).toEqual(made);
        expect(h.assign).not.toHaveBeenCalled();
        // Control: Provian has none, so the request starts over.
        h.fetch.mockImplementation(async () => new Response('{"error":"receipt_not_found"}', { status: 404 }));
        expect(idOf(await runtime.makeAskedDraft(collected, request, HOST, undefined))).toMatch(/^rcp_/);
    });

    it('RED: one deleted here but published comes before a newer draft for the same request', async () => {
        const first = draft();
        await remove(first);
        const second = draft();
        await store.save(second);
        answers(first);
        expect(await runtime.findAsked(asked)).toMatchObject({ deleted: { receipt_id: first.receipt_id } });
        expect(await runtime.declineRequest(request, HOST)).toMatchObject({ deleted: { receipt_id: first.receipt_id } });
        // Control: when Provian has none, the draft is the answer. A published one here needs no question.
        answers(null);
        expect(await runtime.findAsked(asked)).toEqual({ receiptId: second.receipt_id });
        h.fetch.mockReset().mockRejectedValue(new Error('offline'));
        await store.save({ ...second, published: { at_ms: NOW, status: 'confirmed', digest: 'd' } });
        expect(await runtime.findAsked(asked)).toEqual({ receiptId: second.receipt_id });
    });

    it('RED: no answer goes to the app while a deleted receipt may still be published', async () => {
        await remove(draft());
        answers(null);
        await expect(runtime.declineRequest(request, HOST)).rejects.toMatchObject({ code: 'ASKED_PENDING' });
        h.mined.mockRejectedValue(new Error('offline'));
        await expect(runtime.declineRequest(request, HOST)).rejects.toMatchObject({ code: 'ASKED_PENDING' });
        expect(h.assign).not.toHaveBeenCalled();
        // Control: its burn failed, so nothing can publish it and "declined" is true.
        h.mined.mockResolvedValue({ status: 0 });
        expect(await runtime.declineRequest(request, HOST)).toBeNull();
        expect(h.assign).toHaveBeenCalledTimes(1);
    });

    it('RED: an hour later it never came, so the app is told no and the record is gone', async () => {
        await remove(draft(), Date.now() - 3_600_000);
        answers(null);
        expect(files.held.size).toBe(1);
        expect(await runtime.declineRequest(request, HOST)).toBeNull();
        expect(h.assign).toHaveBeenCalledWith(`${request.return_url}?state=inv-7&error=declined`);
        expect(files.held.size).toBe(0);
    });
});

describe('receipts that can\'t be opened', () => {
    const asked = { host: HOST, state: 'inv-7' };

    it('RED: files that came back without their key stop no request, and are listed until the person removes them', async () => {
        const s = draft();
        await store.save(s);
        const gone = draft();
        await store.remove(gone.receipt_id, {
            receipt_id: gone.receipt_id, address: ADDRESS, link_key: gone.link_key, asker: gone.asker as NonNullable<ReceiptState['asker']>, deleted_at_ms: 1, burn_tx: '0x1',
        });
        const before = files.held.size;
        await SecureStore.deleteItemAsync('provian_receipt_store_key'); // a backup on a new phone: the files without the key
        store = new ReceiptStore(files);
        expect(await runtime.findAsked(asked)).toBeNull();
        expect(idOf(await runtime.makeAskedDraft(collected, request, HOST, undefined))).toMatch(/^rcp_/);
        expect(files.held.size).toBe(before + 2); // nothing was removed by itself
        const shut = await runtime.unreadableReceipts();
        expect(shut).toHaveLength(2);
        for (const id of shut) await runtime.removeUnreadable(id);
        expect([await runtime.unreadableReceipts(), files.held.size]).toEqual([[], 2]);
    });

    it('RED: a damaged one of this wallet\'s stops requests until it is removed, and another wallet\'s or an older one never does', async () => {
        const s = draft();
        await store.save(s);
        for (const kind of ['summary', 'draft']) files.held.set(`${s.receipt_id}.${kind}`, (files.held.get(`${s.receipt_id}.${kind}`) as string).slice(0, -4));
        await expect(runtime.findAsked(asked)).rejects.toMatchObject({ code: 'DRAFTS_UNREADABLE' });
        expect([await runtime.unreadableReceipts(), await runtime.receiptUnreadable(s.receipt_id)]).toEqual([[s.receipt_id], true]);
        // The same damage in another wallet's file, and in one from before requests: neither can be this request's answer.
        const mine = files.held.get(`${s.receipt_id}.summary`) as string;
        const older = mine.split('.').slice(2).join('.');
        const others = mine.replace(/^r1\.[^.]+/, `r1.${'A'.repeat(16)}`);
        for (const text of [older, others]) {
            files.held.set(`${s.receipt_id}.summary`, text);
            expect(await runtime.findAsked(asked)).toBeNull();
        }
        // Control: one too damaged to say whose it is stops them.
        files.held.set(`${s.receipt_id}.summary`, '');
        await expect(runtime.findAsked(asked)).rejects.toMatchObject({ code: 'DRAFTS_UNREADABLE' });
        await runtime.removeUnreadable(s.receipt_id);
        expect([await runtime.findAsked(asked), files.held.size]).toEqual([null, 0]);
    });

    it('RED: one file that can\'t even be read stops no request and no list, and can be removed', async () => {
        const [bad, good] = [draft(), draft(undefined, { state: 'another' })];
        await store.save(good);
        await store.save(bad);
        await files.write(`rcp_${'2'.repeat(32)}.deleted`, 'x');
        const { read } = files;
        files.read = async (name) => { if (name.startsWith(bad.receipt_id) || name.endsWith('.deleted')) throw new Error('not UTF-8'); return read(name); };
        expect(await runtime.findAsked(asked)).toBeNull();
        expect((await store.list(ADDRESS)).map((r) => r.receipt_id)).toEqual([good.receipt_id]);
        const shut = await runtime.unreadableReceipts();
        expect(shut).toEqual([bad.receipt_id, `rcp_${'2'.repeat(32)}`].sort());
        expect(await runtime.receiptUnreadable(bad.receipt_id)).toBe(true);
        for (const id of shut) await runtime.removeUnreadable(id);
        expect(files.held.size).toBe(2);
        // When only its summary can't be read, the draft still answers.
        files.read = async (name) => { if (name.endsWith('.summary')) throw new Error('not UTF-8'); return read(name); };
        expect(await runtime.findAsked({ host: HOST, state: 'another' })).toEqual({ receiptId: good.receipt_id });
        // Control: when nothing here can be read, the answer may be among it.
        files.read = async () => { throw new Error('storage'); };
        await expect(runtime.findAsked(asked)).rejects.toMatchObject({ code: 'DRAFTS_UNREADABLE' });
    });

    it('RED: removing one that opens after all removes nothing', async () => {
        const s = draft();
        await store.save(s);
        await runtime.removeUnreadable(s.receipt_id);
        expect(files.held.size).toBe(2);
    });
});
