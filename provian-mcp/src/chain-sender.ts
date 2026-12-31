/**
 * Sign and send the two Base calls `ask_validator` makes for the local agent: its ERC-8004
 * registry request and its PVT burn. Anything else is refused here, whatever asked for it.
 *
 * A named call is signed once. Its exact bytes are on disk before they are sent, so a later call,
 * after a lost reply or a restart, sends those bytes again instead of signing another. Only a
 * transaction Base ran and reverted, or whose nonce another transaction took, is ever replaced.
 */
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { Transaction, Wallet } from 'ethers';
import { BURN_SELECTOR, VALIDATION_REGISTRY, VALIDATION_REQUEST_SELECTOR } from './core/erc8004-validation';
import type { PointerRpc } from './core/protocol-pointer';
import { currentProtocolDeployment, protocolChainNetwork } from './core/protocol-runtime';
import type { ToolContext } from './core/types';

const BASE_CHAIN_ID = 8453;
const RECEIPT_POLLS = 45;
/** Blocks behind the head before a dead transaction counts as dead. */
const SETTLED_BLOCKS = 12n;

export interface ChainSenderDeps {
  readonly rpcs?: readonly PointerRpc[];
  readonly kernel?: () => Promise<string>;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Where named calls are kept (default `~/.provian/erc8004`). */
  readonly directory?: string;
}

export function baseCallSigner(withKey: <T>(use: (privateKey: string) => T) => T, deps: ChainSenderDeps = {}): NonNullable<ToolContext['signBaseCall']> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async ({ to, data, name }) => {
    if (name !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(name)) throw new Error('invalid call name');
    const rpcs = deps.rpcs ?? protocolChainNetwork().rpcs;
    const selector = data.slice(0, 10);
    const target = to.toLowerCase();
    const allowed = selector === VALIDATION_REQUEST_SELECTOR ? target === VALIDATION_REGISTRY.toLowerCase()
      : selector === BURN_SELECTOR ? target === (await (deps.kernel ?? (async () => (await currentProtocolDeployment()).addresses.kernel))()).toLowerCase()
      : false;
    if (!allowed) throw new Error('this server signs only an ERC-8004 validation request or a PVT burn');

    const from = withKey((key) => new Wallet(key).address);
    const directory = deps.directory ?? callDirectory();
    const file = name === undefined ? null : join(directory, `${name}.tx`);
    const handle = (tx: Transaction, resumed: boolean) => callHandle(tx, resumed, rpcs, sleep, () => {
      if (file && !resumed) keep(directory, file, tx.serialized);
    });
    if (file) {
      const saved = readSaved(file);
      if (saved) {
        if (saved.from?.toLowerCase() !== from.toLowerCase() || saved.data.slice(0, 10) !== selector) throw new Error(`${file} does not hold this wallet's call`);
        if (!await neverHappened(saved, rpcs)) return handle(saved, true);
        rmSync(file);
      }
    }
    const [rpc] = rpcs;
    const read = async (method: string, params: readonly unknown[]): Promise<bigint> => BigInt(String(await rpc.request(method, params)));
    const [latest, pending, tip, block] = await Promise.all([
      read('eth_getTransactionCount', [from, 'latest']), read('eth_getTransactionCount', [from, 'pending']),
      read('eth_maxPriorityFeePerGas', []), rpc.request('eth_getBlockByNumber', ['latest', false]) as Promise<{ baseFeePerGas: string }>,
    ]);
    // A nonce chosen beside an unmined transaction could replace it.
    if (latest !== pending) throw new Error('this wallet has a transaction still pending on Base; run this again once it is mined');
    let gas: bigint;
    try { gas = await read('eth_estimateGas', [{ from, to, data }]); } catch {
      throw new Error('Base would not run this transaction: check that this wallet holds enough PVT for the burn and a little ETH on Base for gas');
    }
    const tx = Transaction.from({
      type: 2, chainId: BASE_CHAIN_ID, nonce: Number(latest), to, data, value: 0n, gasLimit: gas * 12n / 10n,
      maxPriorityFeePerGas: tip, maxFeePerGas: BigInt(block.baseFeePerGas) * 2n + tip,
    });
    withKey((key) => { tx.signature = new Wallet(key).signingKey.sign(tx.unsignedHash); });
    return handle(tx, false);
  };
}

const callDirectory = (): string => join(homedir(), '.provian', 'erc8004');

function readSaved(file: string): Transaction | null {
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return Transaction.from(raw);
}

/** On disk whole, or not sent. A second process at the same step finds the file and stops. */
function keep(directory: string, file: string, raw: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}.${Date.now()}`;
  try {
    const fd = openSync(draft, 'wx', 0o600);
    try { writeSync(fd, raw); fsyncSync(fd); } finally { closeSync(fd); }
    try { linkSync(draft, file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('another call just sent this step; call again for its answer. This call sent nothing.');
      throw error;
    }
  } finally { rmSync(draft, { force: true }); }
}

/**
 * True only when every provider agrees, twelve blocks deep: Base ran it and it reverted, or its nonce
 * was already spent by then and there is still no receipt for it. A fresh head proves neither.
 */
async function neverHappened(tx: Transaction, rpcs: readonly PointerRpc[]): Promise<boolean> {
  const verdicts = await Promise.all(rpcs.map(async (r) => {
    const settled = BigInt(String(await r.request('eth_blockNumber', []))) - SETTLED_BLOCKS;
    const spent = BigInt(String(await r.request('eth_getTransactionCount', [tx.from, `0x${settled.toString(16)}`]))) > BigInt(tx.nonce);
    const receipt = await r.request('eth_getTransactionReceipt', [tx.hash]) as { status?: string; blockNumber?: string } | null;
    return receipt ? receipt.status !== '0x1' && BigInt(String(receipt.blockNumber)) <= settled : spent;
  })).catch(() => [false]);
  return verdicts.every(Boolean);
}

/** Send the named call's saved bytes again, if this is the transaction they hold. Needs no key. */
export async function resendNamedCall(name: string, hash: string, deps: ChainSenderDeps = {}): Promise<void> {
  const saved = readSaved(join(deps.directory ?? callDirectory(), `${name}.tx`));
  if (saved?.hash?.toLowerCase() !== hash.toLowerCase()) return;
  await Promise.allSettled((deps.rpcs ?? protocolChainNetwork().rpcs).map((r) => r.request('eth_sendRawTransaction', [saved.serialized])));
}

function callHandle(tx: Transaction, resumed: boolean, rpcs: readonly PointerRpc[], sleep: (ms: number) => Promise<void>, beforeSend: () => void) {
  const hash = tx.hash as string;
  return {
    hash,
    data: tx.data,
    resumed,
    async broadcast() {
      beforeSend();
      const sent = await Promise.allSettled(rpcs.map((r) => r.request('eth_sendRawTransaction', [tx.serialized])));
      // A resumed call may be mined already; whether it was is for its receipt to say.
      if (resumed || sent.some((r) => r.status === 'fulfilled')) return;
      // Both refused or went silent. It may still have been taken, so only its absence counts as not sent.
      await sleep(4_000);
      const seen = await Promise.allSettled(rpcs.map((r) => r.request('eth_getTransactionByHash', [hash])));
      if (seen.every((r) => r.status === 'fulfilled' && r.value === null)) throw new Error('Base did not take the transaction; call again shortly to send it');
    },
    async mined() {
      for (let i = 0; i < RECEIPT_POLLS; i++) {
        for (const r of rpcs) {
          const receipt = await r.request('eth_getTransactionReceipt', [hash]).catch(() => null) as { status?: string } | null;
          if (receipt) return receipt.status === '0x1' ? 'success' as const : 'reverted' as const;
        }
        await sleep(1_000);
      }
      throw new Error(`transaction ${hash} was sent and is not mined yet; run this again shortly`);
    },
  };
}
