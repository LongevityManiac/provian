/**
 * Check a work receipt's evidence file anywhere: this machine's crypto, any public Base RPC, and
 * no Provian server. The rules are in `receipt-wire.ts`; this file only supplies what they read.
 */
import { createPublicKey, verify as verifySignature } from 'crypto';
import * as fs from 'fs';
import { recoverMessageAddress, type Hex } from 'viem';
import { guardedFetcher } from './guarded-fetch';
import {
  verifyReceiptEvidence,
  type ReceiptChain,
  type ReceiptCrypto,
  type ReceiptPins,
  type ReceiptReport,
  type ReceiptVerdict,
} from './receipt-wire';

export const RECEIPT_DEFAULT_RPC_URL = 'https://mainnet.base.org';
/** An evidence file is at most this large. */
export const RECEIPT_MAX_FILE_BYTES = 24 * 1024 * 1024;

/**
 * What this release trusts without asking anyone: Provian's statement keys and the
 * fee floor. A replaced key stays listed, so older receipts keep checking.
 */
export const RECEIPT_PINS: ReceiptPins = Object.freeze({
  keys: Object.freeze({ 'provian-commerce-2026-08a': 'E9YFP9c0ztzFMhdfEwkUN9IGimPHMFd3nH_kBPipdf0' }),
  minimumBurnAtomic: '5000000000000000000',
});

export const nodeReceiptCrypto: ReceiptCrypto = {
  async recoverEip191(text, signature) {
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
    try {
      return (await recoverMessageAddress({ message: text, signature: signature as Hex })).toLowerCase();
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

export interface ReceiptCheckOptions {
  /** Any Base mainnet JSON-RPC endpoint. */
  readonly rpcUrl?: string;
  /** Skip the Base reads. The best verdict is then `consistent`. */
  readonly offline?: boolean;
  readonly pins?: ReceiptPins;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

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

/** One check as a command's status: `ok` (verified) exits 0, `error` exits 1, `incomplete` exits 3. */
export function receiptStatusOf(verdict: ReceiptVerdict): 'ok' | 'incomplete' | 'error' {
  return verdict === 'failed' ? 'error' : verdict === 'verified' ? 'ok' : 'incomplete';
}

/** Check evidence already in memory. */
export async function verifyReceipt(evidence: unknown, options: ReceiptCheckOptions = {}): Promise<ReceiptReport> {
  return verifyReceiptEvidence(
    evidence,
    options.pins ?? RECEIPT_PINS,
    nodeReceiptCrypto,
    options.offline === true
      ? null
      : receiptChainFrom(options.rpcUrl ?? RECEIPT_DEFAULT_RPC_URL, options.fetchFn, options.timeoutMs),
  );
}

/** Check an evidence file on disk. */
export async function verifyReceiptFile(file: string, options: ReceiptCheckOptions = {}): Promise<ReceiptReport & { readonly file: string }> {
  const { size } = await fs.promises.stat(file);
  if (size > RECEIPT_MAX_FILE_BYTES) throw new Error('receipt_file_too_large');
  let evidence: unknown;
  try {
    evidence = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    throw new Error('receipt_file_not_json');
  }
  return { file, ...await verifyReceipt(evidence, options) };
}
