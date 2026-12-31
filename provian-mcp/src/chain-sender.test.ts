import { Transaction, Wallet, Interface } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { baseCallSigner } from './chain-sender';
import { burnCallData, VALIDATION_REGISTRY } from './core/erc8004-validation';

const KEY = `0x${'1'.repeat(64)}`;
const KERNEL = '0xd8d7e0760c4d02540d6b5f0f05ba252349a63322';
const BURN = { to: KERNEL, data: burnCallData(15n * 10n ** 18n) };

function rig(over: Record<string, unknown> = {}) {
  const sent: string[] = [];
  const answers: Record<string, unknown> = { eth_getTransactionCount: '0x7', eth_maxPriorityFeePerGas: '0x64', eth_getBlockByNumber: { baseFeePerGas: '0x3e8' }, eth_estimateGas: '0xc350', eth_getTransactionReceipt: { status: '0x1' }, eth_getTransactionByHash: null, ...over };
  const rpc = { request: vi.fn(async (method: string, params: readonly unknown[]) => {
    if (method === 'eth_sendRawTransaction') sent.push(String(params[0]));
    const a = answers[method];
    const value = typeof a === 'function' ? (a as (p: readonly unknown[]) => unknown)(params) : a;
    if (value instanceof Error) throw value;
    return value;
  }) };
  let opened = 0;
  const withKey = <T>(use: (k: string) => T): T => { opened += 1; return use(KEY); };
  return { sent, rpc, keyUses: () => opened, sign: baseCallSigner(withKey, { rpcs: [rpc], kernel: async () => KERNEL, sleep: async () => undefined }) };
}

describe('the two calls this server signs', () => {
  it('signs a burn for Base, holds it, and sends exactly those bytes on broadcast', async () => {
    const r = rig();
    const held = await r.sign(BURN);
    expect(r.sent).toEqual([]);
    await held.broadcast();
    const tx = Transaction.from(r.sent[0]);
    expect(tx).toMatchObject({ hash: held.hash, from: new Wallet(KEY).address, chainId: 8453n, nonce: 7, value: 0n, data: BURN.data, maxFeePerGas: 2100n, gasLimit: 60000n });
    expect(await held.mined()).toBe('success');
  });

  it('RED: any other call is refused before the key is opened', async () => {
    const erc20 = new Interface(['function transfer(address,uint256)', 'function approve(address,uint256)']);
    const refused = [
      { to: KERNEL, data: erc20.encodeFunctionData('transfer', [VALIDATION_REGISTRY, 1]) }, { to: KERNEL, data: erc20.encodeFunctionData('approve', [VALIDATION_REGISTRY, 1]) },
      { to: VALIDATION_REGISTRY, data: BURN.data }, { to: '0x' + '9'.repeat(40), data: BURN.data }, { to: KERNEL, data: '0x' },
    ];
    for (const call of refused) {
      const r = rig();
      await expect(r.sign(call)).rejects.toThrow(/signs only/);
      expect(r.keyUses()).toBe(0);
    }
  });

  it('RED: with a transaction pending, or one Base would revert, nothing is signed', async () => {
    const pending = rig({ eth_getTransactionCount: (p: readonly unknown[]) => (p[1] === 'pending' ? '0x8' : '0x7') });
    await expect(pending.sign(BURN)).rejects.toThrow(/still pending/);
    await expect(rig({ eth_estimateGas: new Error('reverted') }).sign(BURN)).rejects.toThrow(/enough PVT/);
  });

  it('a send no provider took is an error; one that may have landed is not called unsent', async () => {
    await expect((await rig({ eth_sendRawTransaction: new Error('down') }).sign(BURN)).broadcast()).rejects.toThrow(/nothing was sent/);
    await expect((await rig({ eth_sendRawTransaction: new Error('already known'), eth_getTransactionByHash: { hash: '0x' } }).sign(BURN)).broadcast()).resolves.toBeUndefined();
    await expect((await rig({ eth_sendRawTransaction: new Error('down'), eth_getTransactionByHash: new Error('down') }).sign(BURN)).broadcast()).resolves.toBeUndefined();
  });
});
