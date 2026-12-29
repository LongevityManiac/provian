import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const load = createRequire(import.meta.url);
const fromWeb3 = createRequire(load.resolve('@solana/web3.js'));

it('resolves the wallet SPL codec without a nested native dependency', () => {
  const fromSpl = createRequire(load.resolve('@solana/spl-token'));
  const fromLayout = createRequire(fromSpl.resolve('@solana/buffer-layout-utils'));
  expect(fromLayout.resolve('bigint-buffer')).toBe(
    resolve(import.meta.dirname, '../provian-agent-sdk/compat/unsigned-buffer/index.js'));
  const { createTransferCheckedInstruction } = load('@solana/spl-token');
  const { PublicKey } = load('@solana/web3.js');
  const accounts = [1, 2, 3, 4].map(n => new PublicKey(Buffer.alloc(32, n)));
  const transfer = createTransferCheckedInstruction(...accounts, 0x0102030405060708n, 6);
  expect(transfer.data.toString('hex')).toBe('0c080706050403020106');
  const amount = 0xffffffffffffffffn;
  const { u64 } = fromSpl('@solana/buffer-layout-utils');
  const data = Buffer.alloc(8);
  u64().encode(amount, data, 0);
  expect(u64().decode(data)).toBe(amount);
  expect(() => u64().encode(amount + 1n, data, 0)).toThrow(RangeError);
});

it('supports Solana RPC in runtimes with getRandomValues but no randomUUID', async () => {
  const clientPath = fromWeb3.resolve('jayson/lib/client/browser');
  const generator = createRequire(clientPath).resolve('../../generateId');
  const mod = {};
  runInNewContext(readFileSync(generator, 'utf8'), {
    module: mod, crypto: { getRandomValues: bytes => bytes.fill(1) },
  });
  const Client = fromWeb3('jayson/lib/client/browser');
  const client = new Client((body, done) => {
    const { method, id } = JSON.parse(body);
    expect(method).toBe('getSlot');
    expect(id).toBe('01010101-0101-4101-8101-010101010101');
    done(null, JSON.stringify({ jsonrpc: '2.0', id, result: 42 }));
  }, { generator: mod.exports });
  const response = await new Promise((ok, fail) =>
    client.request('getSlot', [], (err, value) => err ? fail(err) : ok(value)));
  expect(response.result).toBe(42);
});
