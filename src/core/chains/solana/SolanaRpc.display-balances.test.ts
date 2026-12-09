import { beforeEach, describe, expect, it, vi } from 'vitest';
import ProxyConfig from '../../../services/ProxyConfig';
import { SolanaRpc } from './SolanaRpc';

vi.mock('../../../services/ProxyConfig', () => ({ default: { proxyFetch: vi.fn() } }));
vi.mock('../../network/apiFetch', () => ({ apiFetch: vi.fn() }));
vi.mock('./config', () => ({ getActiveSolanaCluster: () => ({ alchemyNetwork: 'solana-mainnet' }) }));

const proxy = vi.mocked(ProxyConfig.proxyFetch);
const tokenAccounts = (...amounts: string[]) => ({
    value: amounts.map(amount => ({ account: { data: { parsed: { info: { tokenAmount: { amount, decimals: 6 } } } } } })),
});
type Call = { jsonrpc: '2.0'; id: number; method: string; params: unknown[] };
const result = (call: Call, value: unknown) => ({ jsonrpc: '2.0', id: call.id, result: value });

beforeEach(() => { proxy.mockReset(); });

describe('wallet display Solana balances', () => {
    it('reads all six assets in one request and maps unordered responses to the right mint', async () => {
        const mints = ['usdc', 'bonk', 'jup', 'wif', 'pyusd'];
        proxy.mockImplementation(async (_service, _path, options) => {
            const calls: Call[] = JSON.parse(String(options?.body));
            expect(calls).toHaveLength(6);
            expect(calls[0]).toMatchObject({ method: 'getBalance', params: ['owner', { commitment: 'confirmed' }] });
            expect(calls.slice(1).map(call => call.params[1])).toEqual(mints.map(mint => ({ mint })));
            return Response.json(calls.map((call, index) => result(call, index === 0 ? { value: 42 } :
                index === 1 ? tokenAccounts('1000000', '500005') : tokenAccounts())).reverse());
        });
        const balances = await new SolanaRpc().getDisplayBalances('owner', mints);
        expect(proxy).toHaveBeenCalledOnce();
        expect(balances.lamports).toEqual({ status: 'fulfilled', value: 42 });
        expect(balances.tokens[0]).toEqual({ status: 'fulfilled', value: { amount: '1500005', decimals: 6, uiAmountString: '1.500005' } });
        expect(balances.tokens.slice(1)).toEqual(mints.slice(1).map(() => ({ status: 'fulfilled', value: null })));
    });

    it('keeps batch successes and retries only the missing and failed calls', async () => {
        proxy.mockImplementation(async (_service, _path, options) => {
            const call: Call | Call[] = JSON.parse(String(options?.body));
            if (Array.isArray(call)) return Response.json([
                { jsonrpc: '2.0', id: call[2].id, error: { code: -32603, message: 'Retry' } },
                result(call[1], tokenAccounts('9000000')),
            ]);
            return Response.json(result(call, call.method === 'getBalance' ? { value: 42 } : tokenAccounts('2000000')));
        });
        const balances = await new SolanaRpc().getDisplayBalances('owner', ['usdc', 'pyusd']);
        expect(proxy).toHaveBeenCalledTimes(3);
        expect(balances.lamports).toEqual({ status: 'fulfilled', value: 42 });
        expect(balances.tokens.map(entry => entry.status === 'fulfilled' ? entry.value?.amount : null))
            .toEqual(['9000000', '2000000']);
        const retried = proxy.mock.calls.slice(1).map(([, , options]) => JSON.parse(String(options?.body)) as Call);
        expect(retried.map(call => [call.method, call.params[1]])).toEqual([
            ['getBalance', { commitment: 'confirmed' }], ['getTokenAccountsByOwner', { mint: 'pyusd' }],
        ]);
    });
});
