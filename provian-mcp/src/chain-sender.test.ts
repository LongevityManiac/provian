import { Transaction, Wallet, Interface } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { baseCallSigner, resendNamedCall } from './chain-sender';
import { burnCallData, VALIDATION_REGISTRY } from './core/erc8004-validation';

const KEY = `0x${'1'.repeat(64)}`;
const KERNEL = '0xd8d7e0760c4d02540d6b5f0f05ba252349a63322';
const BURN = { to: KERNEL, data: burnCallData(15n * 10n ** 18n) };

function rig(over: Record<string, unknown> = {}, directory = mkdtempSync(join(tmpdir(), 'erc8004-'))) {
  const sent: string[] = [];
  const answers: Record<string, unknown> = { eth_blockNumber: '0x64', eth_getTransactionCount: '0x7', eth_maxPriorityFeePerGas: '0x64', eth_getBlockByNumber: { baseFeePerGas: '0x3e8' }, eth_estimateGas: '0xc350', eth_getTransactionReceipt: { status: '0x1' }, eth_getTransactionByHash: null, ...over };
  const rpc = { request: vi.fn(async (method: string, params: readonly unknown[]) => {
    if (method === 'eth_sendRawTransaction') sent.push(String(params[0]));
    const a = answers[method];
    const value = typeof a === 'function' ? (a as (p: readonly unknown[]) => unknown)(params) : a;
    if (value instanceof Error) throw value;
    return value;
  }) };
  let opened = 0;
  const withKey = <T>(use: (k: string) => T): T => { opened += 1; return use(KEY); };
  return { sent, rpc, directory, keyUses: () => opened, sign: baseCallSigner(withKey, { rpcs: [rpc], kernel: async () => KERNEL, sleep: async () => undefined, directory }) };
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
    await expect((await rig({ eth_sendRawTransaction: new Error('down') }).sign(BURN)).broadcast()).rejects.toThrow(/did not take/);
    await expect((await rig({ eth_sendRawTransaction: new Error('already known'), eth_getTransactionByHash: { hash: '0x' } }).sign(BURN)).broadcast()).resolves.toBeUndefined();
    await expect((await rig({ eth_sendRawTransaction: new Error('down'), eth_getTransactionByHash: new Error('down') }).sign(BURN)).broadcast()).resolves.toBeUndefined();
  });
});

describe('a named call is signed once', () => {
  const NAMED = { ...BURN, name: 'burn-0xabc-0' };
  const unmined = { eth_getTransactionReceipt: null };

  it('after a restart, whatever nonce and fees Base has now, the same bytes are sent again', async () => {
    const first = rig(unmined);
    const held = await first.sign(NAMED);
    expect(held.resumed).toBe(false);
    expect(readdirSync(first.directory)).toEqual([]); // nothing is kept until it is about to be sent
    await held.broadcast();
    expect(statSync(join(first.directory, 'burn-0xabc-0.tx')).mode & 0o777).toBe(0o600);
    const later = rig({ ...unmined, eth_getTransactionCount: '0x7', eth_maxPriorityFeePerGas: '0x999' }, first.directory);
    const again = await later.sign({ ...NAMED, data: burnCallData(16n * 10n ** 18n) });
    expect(again).toMatchObject({ resumed: true, hash: held.hash, data: BURN.data });
    await again.broadcast();
    expect(later.sent).toEqual(first.sent);
  });

  it('one that Base never took is kept and sent again, not signed again', async () => {
    const first = rig({ ...unmined, eth_sendRawTransaction: new Error('rate limited') });
    const held = await first.sign(NAMED);
    await expect(held.broadcast()).rejects.toThrow(/did not take/);
    const again = await rig(unmined, first.directory).sign(NAMED);
    expect(again).toMatchObject({ resumed: true, hash: held.hash });
  });

  it('is replaced only when it can never take effect: reverted, or its nonce spent by something else, twelve blocks deep', async () => {
    const start = async () => { const r = rig(unmined); const held = await r.sign(NAMED); await held.broadcast(); return { directory: r.directory, hash: held.hash }; };
    const settled = '0x58'; // the head, 0x64, less twelve
    const count = (deep: string) => (p: readonly unknown[]) => (p[1] === settled ? deep : '0x8');
    for (const dead of [{ eth_getTransactionReceipt: { status: '0x0', blockNumber: settled } }, { ...unmined, eth_getTransactionCount: count('0x8') }]) {
      expect((await rig(dead, (await start()).directory).sign(NAMED)).resumed).toBe(false);
    }
    // RED: mined, still waiting, unreadable, or too recent to tell (a node whose receipts lag its nonces) all keep the one burn.
    for (const alive of [
      { eth_getTransactionReceipt: { status: '0x1', blockNumber: settled }, eth_getTransactionCount: count('0x8') }, unmined,
      { eth_getTransactionReceipt: new Error('down'), eth_getTransactionCount: count('0x8') },
      { ...unmined, eth_getTransactionCount: count('0x7') }, { eth_getTransactionReceipt: { status: '0x0', blockNumber: '0x59' } },
    ]) {
      const s = await start();
      expect(await rig(alive, s.directory).sign(NAMED)).toMatchObject({ resumed: true, hash: s.hash });
    }
  });

  it('a call Base never took can be sent again by its hash alone, and nothing else can', async () => {
    const first = rig({ ...unmined, eth_sendRawTransaction: new Error('rate limited'), eth_getTransactionByHash: new Error('down') });
    const held = await first.sign(NAMED);
    await held.broadcast();
    const later = rig();
    const again = (name: string, hash: string) => resendNamedCall(name, hash, { rpcs: [later.rpc], directory: first.directory });
    await again('burn-other-0', held.hash);
    await again(NAMED.name, `0x${'1'.repeat(64)}`);
    expect(later.sent).toEqual([]);
    await again(NAMED.name, held.hash);
    expect(later.sent).toEqual([first.sent[0]]);
  });

  it('a step that could not be written is not sent, and leaves nothing behind to trip on', async () => {
    const r = rig(unmined, join(mkdtempSync(join(tmpdir(), 'erc8004-')), 'sub'));
    const held = await r.sign(NAMED);
    writeFileSync(r.directory, 'a file where the directory should be');
    await expect(held.broadcast()).rejects.toThrow();
    expect(r.sent).toEqual([]);
    rmSync(r.directory);
    await (await r.sign(NAMED)).broadcast();
    expect(readdirSync(r.directory)).toEqual(['burn-0xabc-0.tx']); // and no drafts
  });

  it('RED: two processes at the same step send one; a file from another wallet or step is refused', async () => {
    const a = rig(unmined); const b = rig(unmined, a.directory);
    const [one, two] = [await a.sign(NAMED), await b.sign(NAMED)];
    await one.broadcast();
    await expect(two.broadcast()).rejects.toThrow(/sent nothing/);
    expect(b.sent).toEqual([]);
    await expect(a.sign({ ...BURN, name: '../x' })).rejects.toThrow(/name/);
    const stranger = baseCallSigner((use) => use(`0x${'2'.repeat(64)}`), { rpcs: [a.rpc], kernel: async () => KERNEL, directory: a.directory });
    await expect(stranger(NAMED)).rejects.toThrow(/does not hold/);
  });
});
