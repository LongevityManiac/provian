import { describe, expect, it, vi } from 'vitest';
import { cmdReceipt } from './receipt-commands';

const report = (verdict: string) => ({ file: 'r.json', verdict, checks: [], hidden_count: 0, answers: [] }) as never;

describe('provian receipt check', () => {
  it.each([['verified', 'ok'], ['confirming', 'incomplete'], ['consistent', 'incomplete'], ['failed', 'error']])('%s → %s', async (verdict, status) => {
    const checkReceipt = vi.fn(async () => report(verdict));
    expect(await cmdReceipt(['check', 'r.json'], {}, { checkReceipt, env: {} })).toMatchObject({ status, verdict });
    expect(checkReceipt).toHaveBeenCalledWith('r.json', { rpcUrl: 'https://mainnet.base.org' });
  });

  it('--offline names no RPC; a missing file name is an error and an unreachable RPC is unavailable, never a verdict', async () => {
    const checkReceipt = vi.fn(async () => report('consistent'));
    await cmdReceipt(['check', 'r.json'], { offline: true }, { checkReceipt, env: {} });
    expect(checkReceipt).toHaveBeenCalledWith('r.json', { offline: true });
    expect(await cmdReceipt(['check'], {}, { checkReceipt, env: {} })).toMatchObject({ status: 'error' });
    const down = await cmdReceipt(['check', 'r.json'], {}, { checkReceipt: async () => { throw new Error('base_rpc_unavailable'); }, env: {} });
    expect(down).toEqual({ status: 'unavailable', error: 'could not check r.json: base_rpc_unavailable' });
  });
});
