/**
 * Sign and send the two Base calls `ask_validator` makes for the local agent: its ERC-8004
 * registry request and its PVT burn. Anything else is refused here, whatever asked for it.
 */
import { Transaction, Wallet } from 'ethers';
import { BURN_SELECTOR, VALIDATION_REGISTRY, VALIDATION_REQUEST_SELECTOR } from './core/erc8004-validation';
import type { PointerRpc } from './core/protocol-pointer';
import { currentProtocolDeployment, protocolChainNetwork } from './core/protocol-runtime';
import type { ToolContext } from './core/types';

const BASE_CHAIN_ID = 8453;
const RECEIPT_POLLS = 45;

export interface ChainSenderDeps {
  readonly rpcs?: readonly PointerRpc[];
  readonly kernel?: () => Promise<string>;
  readonly sleep?: (ms: number) => Promise<void>;
}

export function baseCallSigner(withKey: <T>(use: (privateKey: string) => T) => T, deps: ChainSenderDeps = {}): NonNullable<ToolContext['signBaseCall']> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async ({ to, data }) => {
    const rpcs = deps.rpcs ?? protocolChainNetwork().rpcs;
    const selector = data.slice(0, 10);
    const target = to.toLowerCase();
    const allowed = selector === VALIDATION_REQUEST_SELECTOR ? target === VALIDATION_REGISTRY.toLowerCase()
      : selector === BURN_SELECTOR ? target === (await (deps.kernel ?? (async () => (await currentProtocolDeployment()).addresses.kernel))()).toLowerCase()
      : false;
    if (!allowed) throw new Error('this server signs only an ERC-8004 validation request or a PVT burn');

    const from = withKey((key) => new Wallet(key).address);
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
    const raw = tx.serialized;
    const hash = tx.hash as string;
    return {
      hash,
      async broadcast() {
        const sent = await Promise.allSettled(rpcs.map((r) => r.request('eth_sendRawTransaction', [raw])));
        if (sent.some((r) => r.status === 'fulfilled')) return;
        // Both refused or went silent. It may still have been taken, so only its absence counts as not sent.
        await sleep(4_000);
        const seen = await Promise.allSettled(rpcs.map((r) => r.request('eth_getTransactionByHash', [hash])));
        if (seen.every((r) => r.status === 'fulfilled' && r.value === null)) throw new Error('Base did not take the transaction; nothing was sent');
      },
      async mined() {
        for (let i = 0; i < RECEIPT_POLLS; i++) {
          for (const r of rpcs) {
            const receipt = await r.request('eth_getTransactionReceipt', [hash]).catch(() => null) as { status?: string } | null;
            if (receipt) return receipt.status === '0x1' ? 'success' : 'reverted';
          }
          await sleep(1_000);
        }
        throw new Error(`transaction ${hash} was sent and is not mined yet; run this again shortly`);
      },
    };
  };
}
