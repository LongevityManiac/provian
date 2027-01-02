/** Ask only for ETH. No answer from another app establishes what the wallet holds. */
import { Platform } from 'react-native';
import { receiptNetworkFeeOk, receiptReturnHost } from '../meter/receipt-request';
import type { ReceiptAsker } from './receiptBuild';

const WAIT_MS = 60_000;
const POLL_MS = 3_000;

type Status = 'sent' | 'enough' | 'waiting';
type Refusal = 'unknown' | 'not_covered' | 'no_pvt' | 'try_later';
type Reply = { readonly ok: boolean; readonly bytes: Uint8Array };
type FeeRequest = { url: string; host: string; state: string; address: string; need_wei: string };

function readReply({ ok, bytes }: Reply): Status | Refusal | null {
    if (bytes.length > 1024) return null;
    const text = new TextDecoder().decode(bytes);
    const raw: unknown = JSON.parse(text);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const { v, status, tx, wei, error } = raw as Record<string, unknown>;
    const keys = Object.keys(raw);
    // Every allowed reply is flat and none of its values contains a comma.
    // JSON.parse alone silently keeps the last of two conflicting statuses.
    if (keys.length !== text.split(',').length) return null;
    if (keys.length === 1 && (error === 'unknown' || error === 'not_covered' || error === 'no_pvt' || error === 'try_later')) return error;
    if (!ok || v !== 1 || keys.some((k) => !['v', 'status', 'tx', 'wei'].includes(k))) return null;
    if (tx !== undefined && !(typeof tx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(tx))) return null;
    if (wei !== undefined && !(typeof wei === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(wei))) return null;
    return status === 'sent' || status === 'enough' || status === 'waiting' ? status : null;
}

async function post(request: FeeRequest, signal: AbortSignal): Promise<Reply | null> {
    if (Platform.OS === 'web') {
        const worker = new Worker('/receipt-fee-worker.js');
        try {
            return await new Promise<Reply | null>((resolve) => {
                signal.addEventListener('abort', () => resolve(null), { once: true });
                worker.onerror = () => resolve(null);
                worker.onmessage = (event: MessageEvent<Reply | null>) => resolve(event.data);
                worker.postMessage(request);
            });
        } finally {
            worker.terminate();
        }
    }
    // React Native's XMLHttpRequest-based fetch follows redirects. Expo's native
    // implementation disables them in URLSession and OkHttp and streams the body.
    const { fetch } = await import('expo/fetch');
    const { url, state, address, need_wei } = request;
    const response = await fetch(url, {
        method: 'POST', credentials: 'omit', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ v: 1, state, address, need_wei }),
    });
    if (response.redirected || !response.body) return null;
    const bytes = new Uint8Array(1024);
    const reader = response.body.getReader();
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes.set(value, size); // refuses a chunk that would exceed the limit
        size += value.length;
    }
    return { ok: response.ok, bytes: bytes.subarray(0, size) };
}

/** Also bound reads that stall after the headers, and Base reads that never answer. */
async function limited<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
            run(controller.signal),
        ]);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
}

export async function askNetworkFee(
    asker: ReceiptAsker, address: string, gas: bigint, timeLeft = 30_000,
): Promise<Status | Refusal | null> {
    const { network_fee: url, host, state } = asker;
    if (receiptReturnHost(asker.return_url) !== host || !receiptNetworkFeeOk(url, host)) return null;
    return limited(Math.min(30_000, timeLeft), async (signal) => {
        const reply = await post({ url, host, state, address, need_wei: gas.toString() }, signal);
        return reply === null ? null : readReply(reply);
    });
}

/** Only 'waiting' invites another POST. Stop polling on a refusal or when Base
 * shows enough. The caller always rechecks the actual cost and both balances. */
export async function requestNetworkFee(
    asker: ReceiptAsker, address: string, gas: bigint,
    balance: () => Promise<bigint>, sleep: (ms: number) => Promise<void>,
): Promise<void> {
    let answer = await askNetworkFee(asker, address, gas);
    const deadline = Date.now() + WAIT_MS;
    // Count scheduled delays too, in case the device clock moves backwards.
    for (let waited = 0; waited < WAIT_MS; waited += POLL_MS) {
        const left = deadline - Date.now();
        if (left <= 0) return;
        if (waited > 0 && answer === 'waiting') answer = await askNetworkFee(asker, address, gas, left);
        if (answer !== 'sent' && answer !== 'waiting') return;
        const readTime = deadline - Date.now();
        if (readTime <= 0) return;
        const held = await limited(readTime, balance);
        if (held !== null && held >= gas) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        await sleep(Math.min(POLL_MS, remaining));
    }
}
