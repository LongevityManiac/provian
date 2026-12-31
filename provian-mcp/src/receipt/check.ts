/**
 * Check a work receipt's evidence on this machine: its own crypto, any Base RPC, and no Provian
 * server. The rules are the published ones (`receipt-wire.ts`, byte-identical to
 * @provian/agent-sdk). RECEIPT_PINS and receiptChainFrom are the SDK's own text
 * (`provian-agent-sdk/src/receipt.ts`). `scripts/check-pe-export-wire-parity.sh` refuses any difference.
 */
import { createPublicKey, verify as verifySignature } from 'crypto';
import { verifyMessage } from 'ethers';
import { guardedFetcher } from '../core/guarded-fetch';
import { verifyReceiptEvidence, type ReceiptChain, type ReceiptCrypto, type ReceiptPins, type ReceiptReport } from './receipt-wire';

const DEFAULT_RPC_URL = 'https://mainnet.base.org';

/**
 * What this release trusts without asking anyone: Provian's statement keys and the
 * fee floor. A replaced key stays listed, so older receipts keep checking.
 */
export const RECEIPT_PINS: ReceiptPins = Object.freeze({
  keys: Object.freeze({ 'provian-commerce-2026-08a': 'E9YFP9c0ztzFMhdfEwkUN9IGimPHMFd3nH_kBPipdf0' }),
  minimumBurnAtomic: '5000000000000000000',
});

/** The two Base reads over one RPC endpoint. A read that gets no answer throws. */
export function receiptChainFrom(rpcUrl: string, fetchFn: typeof fetch = guardedFetcher(), timeoutMs = 20_000): ReceiptChain {
  const call = async (method: string, params: unknown[]): Promise<unknown> => {
    const response = await fetchFn(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json().catch(() => null) as { result?: unknown; error?: { message?: unknown } } | null;
    if (!response.ok || body === null || body.error !== undefined || !('result' in body)) {
      throw new Error(`base_rpc_unavailable: ${method} (${String(body?.error?.message ?? response.status)})`);
    }
    return body.result;
  };
  let chainId: Promise<void> | null = null;
  // A reply from another network would look like a missing burn. Refuse it as a wrong endpoint.
  const onBase = (): Promise<void> => (chainId ??= call('eth_chainId', []).then((id) => {
    if (Number(id) !== 8453) throw new Error('base_rpc_wrong_chain');
  }));
  return {
    async ethCall(to, data) {
      await onBase();
      const result = await call('eth_call', [{ to, data }, 'latest']);
      // An empty or cut-off reply is a node that could not answer, never "not on Base".
      if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{320,}$/.test(result)) throw new Error('base_rpc_unavailable: eth_call (no answer)');
      return result;
    },
    async getTransactionReceipt(txHash) {
      await onBase();
      const result = await call('eth_getTransactionReceipt', [txHash]) as Awaited<ReturnType<ReceiptChain['getTransactionReceipt']>>;
      if (result !== null && !((result.status === '0x0' || result.status === '0x1') && Array.isArray(result.logs))) {
        throw new Error('base_rpc_unavailable: eth_getTransactionReceipt (no answer)');
      }
      return result;
    },
  };
}

const receiptCrypto: ReceiptCrypto = {
  recoverEip191(text, signature) {
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
    try {
      return verifyMessage(text, signature).toLowerCase();
    } catch {
      return null;
    }
  },
  verifyEd25519(signingInput, signatureB64url, jwkX) {
    try {
      const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwkX }, format: 'jwk' });
      return verifySignature(null, Buffer.from(signingInput, 'utf8'), key, Buffer.from(signatureB64url, 'base64url'));
    } catch {
      return false;
    }
  },
  decodeBase64Url: (value) => Buffer.from(value, 'base64url').toString('utf8'),
};

/** Throws when Base gives no answer: that is no verdict. */
export async function checkReceiptEvidence(evidence: unknown, { rpcUrl, chain, pins = RECEIPT_PINS }: { readonly rpcUrl?: string; readonly chain?: ReceiptChain | null; readonly pins?: ReceiptPins } = {}): Promise<ReceiptReport> {
  return verifyReceiptEvidence(evidence, pins, receiptCrypto, chain === undefined ? receiptChainFrom(rpcUrl ?? DEFAULT_RPC_URL) : chain);
}
