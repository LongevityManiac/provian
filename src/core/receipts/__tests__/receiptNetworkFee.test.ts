import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askNetworkFee, requestNetworkFee } from '../receiptNetworkFee';

const send = vi.hoisted(() => vi.fn());
const platform = vi.hoisted(() => ({ OS: 'ios' }));
vi.mock('expo/fetch', () => ({ fetch: send }));
vi.mock('react-native', () => ({ Platform: platform }));

const url = 'https://work.example/fee';
const asker = { host: 'work.example', return_url: 'https://work.example/done', state: 'invoice-1', app: 'Example', network_fee: url };
const address = '0x' + 'ab'.repeat(20);
const ask = () => askNetworkFee(asker, address, 9007199254740993n);
const sent = { v: 1, status: 'sent', tx: '0x' + 'ab'.repeat(32), wei: '9007199254740993' };
const expected = { v: 1, state: asker.state, address, need_wei: '9007199254740993' };
const reply = (value: unknown, status = 200) => send.mockResolvedValueOnce(Response.json(value, { status }));

beforeEach(() => {
    send.mockReset();
    platform.OS = 'ios';
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('the network fee call', () => {
    it('sends only the version, state, address and exact wei, with no cookies or redirects', async () => {
        reply(sent);
        expect(await ask()).toBe('sent');
        expect(send).toHaveBeenCalledWith(url, {
            method: 'POST', credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal),
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(expected),
        });
    });

    it('checks the stored host again before sending anything', async () => {
        for (const over of [{ host: 'other.example' }, { network_fee: 'https://other.example/fee' }, { return_url: 'https://other.example/done' }]) {
            expect(await askNetworkFee({ ...asker, ...over }, address, 1n)).toBeNull();
        }
        expect(send).not.toHaveBeenCalled();
    });

    it('reads the three answers and all four refusals', async () => {
        for (const status of ['sent', 'enough', 'waiting']) {
            reply({ v: 1, status });
            expect(await ask()).toBe(status);
        }
        for (const error of ['unknown', 'not_covered', 'no_pvt', 'try_later']) {
            reply({ error }, 403);
            expect(await ask()).toBe(error);
        }
    });

    it('rejects bad replies, including a success on an error response and an oversized chunked body', async () => {
        for (const invalid of [null, [], {}, { ...sent, v: '1' }, { ...sent, status: 'paid' }, { ...sent, tx: address },
            { ...sent, wei: 2 }, { ...sent, wei: '-1' }, { ...sent, extra: 1 }, { ...sent, error: 'unknown' }, { error: 'oops' }]) {
            reply(invalid);
            expect(await ask()).toBeNull();
        }
        reply(sent, 503);
        send.mockResolvedValueOnce(new Response('{'));
        send.mockResolvedValueOnce(new Response('{"v":1,"status":"sent","status":"waiting"}'));
        send.mockResolvedValueOnce(new Response(new ReadableStream({
            start(c) {
                c.enqueue(new TextEncoder().encode(JSON.stringify(sent)));
                c.enqueue(new Uint8Array(1024).fill(32));
                c.close();
            },
        })));
        for (let i = 0; i < 4; i++) expect(await ask()).toBeNull();
    });

    it('aborts after 30 seconds even with headers and a stalled body', async () => {
        vi.useFakeTimers();
        send.mockResolvedValueOnce(new Response(new ReadableStream()));
        const result = ask();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await result).toBeNull();
        expect(send.mock.calls[0][1].signal.aborted).toBe(true);
    });

    it('checks Base for at most a minute, including a stalled last read', async () => {
        vi.useFakeTimers();
        reply(sent);
        const balance = vi.fn().mockResolvedValueOnce(0n).mockReturnValue(new Promise(() => undefined));
        const wait = requestNetworkFee(asker, address, 5n, balance, (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        await vi.advanceTimersByTimeAsync(60_000);
        await wait;
        expect(balance).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('runs the web worker with the same limits while the page keeps its connection policy', async () => {
        platform.OS = 'web';
        const terminate = vi.fn();
        vi.stubGlobal('Worker', class {
            terminate = terminate;
            onmessage?: (event: { data: unknown }) => void;
            constructor(private path: string) {}
            postMessage(data: unknown) {
                const self = { onmessage: vi.fn(), postMessage: (answer: unknown) => this.onmessage?.({ data: answer }) };
                runInNewContext(readFileSync('public' + this.path, 'utf8'), { self, fetch: send, URL });
                self.onmessage({ data });
            }
        });
        reply(sent);
        expect(await ask()).toBe('sent');
        expect(send).toHaveBeenCalledWith(url, expect.objectContaining({
            method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', body: JSON.stringify(expected),
        }));
        send.mockResolvedValueOnce(new Response(JSON.stringify(sent).padEnd(1025)));
        expect(await ask()).toBeNull();
        expect(terminate).toHaveBeenCalledTimes(2);
        const nginx = readFileSync('web-app/nginx.conf', 'utf8');
        expect(nginx.match(/set \$csp "([^"]+)"/)?.[1]).not.toMatch(/connect-src [^;]* https:(?: |;)/);
        expect(nginx).toMatch(/location = \/receipt-fee-worker\.js \{[^}]*connect-src https:;/);
    });
});
