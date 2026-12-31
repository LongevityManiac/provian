import { beforeEach, expect, it, vi } from 'vitest';
import { custom } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Transaction } from 'ethers';
import type { NonceJournalStore } from './canonical-nonce';

const f = vi.hoisted(() => ({
  pointerChecks: 0,
  failNextPointerCheck: false,
  failNextBroadcast: false,
  sent: [] as string[],
}));

vi.mock('./protocol-runtime', async () => (await import('./__test-helpers__/protocol-runtime.js')).protocolRuntimeFixture);
vi.mock('./protocol-transaction', async (orig) => {
  const actual = await orig<typeof import('./protocol-transaction')>();
  return {
    ...actual,
    assertCurrentProtocolTransaction: vi.fn(async () => {
      f.pointerChecks++;
      if (f.failNextPointerCheck) {
        f.failNextPointerCheck = false;
        throw new Error('protocol_contract_retired');
      }
      return (await import('./__test-helpers__/protocol-runtime.js')).protocolRuntimeFixture.verifiedProtocolSnapshot();
    }),
  };
});

import { sendTransaction, recoverEvmTransaction, resumeNamedTransaction } from './evm-signer';

const PK = `0x${'42'.repeat(32)}` as `0x${string}`;
const wallet = { privateKeyHex: PK, address: privateKeyToAccount(PK).address };
const target = `0x${'33'.repeat(20)}`;
const call = '0xa9059cbb' + '0'.repeat(128);
const FEES = { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };

function memoryStore(): NonceJournalStore {
  const map = new Map<string, unknown>();
  return {
    transact: async (key, change) => {
      const next = change((map.get(key) ?? null) as never);
      map.set(key, next);
      return next;
    },
  };
}

function fakeTransport() {
  return custom({
    async request({ method, params }: { method: string; params?: unknown[] }) {
      switch (method) {
        case 'eth_chainId': return '0x2105';
        case 'eth_getCode': return '0x6080';
        case 'eth_getTransactionCount': return '0x0';
        case 'eth_estimateGas': return '0xc350';
        case 'eth_blockNumber': return '0x1';
        case 'eth_getTransactionReceipt': return null;
        case 'eth_sendRawTransaction': {
          const raw = String(params?.[0]);
          if (f.failNextBroadcast) {
            f.failNextBroadcast = false;
            throw new Error('temporary_rpc_down');
          }
          f.sent.push(raw);
          return Transaction.from(raw).hash;
        }
        default: return '0x0';
      }
    },
  });
}

beforeEach(() => {
  f.pointerChecks = 0;
  f.failNextPointerCheck = false;
  f.failNextBroadcast = false;
  f.sent = [];
});

it('fresh Base sendTransaction runs assertCurrentProtocolTransaction once at signing, not twice', async () => {
  const store = memoryStore();
  await sendTransaction(wallet, {
    to: target,
    data: call,
    chain: 'base',
    allowUnlistedTarget: true,
    ...FEES,
    transport: fakeTransport(),
    nonceJournalStore: store,
  });
  expect(f.sent).toHaveLength(1);
  expect(f.pointerChecks).toBe(1);
});

it('resumed/recovered Base transaction signed earlier is still re-checked before broadcast', async () => {
  const store = memoryStore();
  const opId = 'sdk_resume_op_1';
  const transport = fakeTransport();

  f.failNextBroadcast = true;
  await expect(sendTransaction(wallet, {
    to: target,
    data: call,
    chain: 'base',
    allowUnlistedTarget: true,
    operationId: opId,
    ...FEES,
    transport,
    nonceJournalStore: store,
  })).rejects.toThrow('SUBMISSION_UNCERTAIN');
  expect(f.pointerChecks).toBe(1);
  expect(f.sent).toHaveLength(0);

  // Recovering the previously signed tx MUST re-check the protocol pointer before broadcast.
  f.failNextPointerCheck = true;
  await expect(recoverEvmTransaction(wallet, 'base', opId, {
    transport,
    nonceJournalStore: store,
  })).rejects.toThrow('SUBMISSION_UNCERTAIN');
  expect(f.pointerChecks).toBe(2);
  expect(f.sent).toHaveLength(0);

  // Once the pointer check succeeds, recovery broadcasts cleanly.
  await recoverEvmTransaction(wallet, 'base', opId, {
    transport,
    nonceJournalStore: store,
  });
  expect(f.pointerChecks).toBe(3);
  expect(f.sent).toHaveLength(1);
});

it('a named step returns the bytes already signed for it, and null when none were', async () => {
  const nonceJournalStore = memoryStore();
  const opts = { transport: fakeTransport(), nonceJournalStore, allowUnlistedTarget: true };
  expect(await resumeNamedTransaction(wallet, 'base', 'step-0', opts)).toBeNull();
  // Named, and stopped before anything was signed.
  f.failNextPointerCheck = true;
  await expect(sendTransaction(wallet, { ...opts, ...FEES, gas: 50_000n, to: target, data: call, chain: 'base', operationId: 'step-0' } as never)).rejects.toThrow('protocol_contract_retired');
  expect(await resumeNamedTransaction(wallet, 'base', 'step-0', opts)).toBeNull();
  const sent = await sendTransaction(wallet, { ...opts, ...FEES, gas: 50_000n, to: target, data: call, chain: 'base', operationId: 'step-0' } as never);
  expect(await resumeNamedTransaction(wallet, 'base', 'step-0', opts)).toMatchObject({ hash: sent.hash, data: expect.stringContaining(call) });
});
