/**
 * Check a work receipt in the reader's own browser. The rules are the published ones
 * (`receipt-wire.ts`, byte-identical to @provian/agent-sdk). This file supplies what they read:
 * the signature checks and Base, through any public RPC.
 *
 * RECEIPT_PINS and receiptChainFrom are the SDK's own text (`provian-agent-sdk/src/receipt.ts`).
 * `scripts/check-pe-export-wire-parity.sh` refuses any difference.
 */
import { ed25519 } from '@noble/curves/ed25519';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak256Bytes } from './export-hash';
import { bytesToHexLower, hexToBytesStrict, utf8Bytes } from './meter-wire';
import { fromBase64Url } from './private';
import {
  verifyReceiptEvidence,
  type ReceiptChain,
  type ReceiptCheck,
  type ReceiptCheckName,
  type ReceiptCrypto,
  type ReceiptPins,
  type ReceiptReport,
} from './receipt-wire';

export const RECEIPT_MAX_FILE_BYTES = 24 * 1024 * 1024;
/** Tried in order. Each answers browsers directly and needs no key. */
export const PUBLIC_BASE_RPCS = ['https://mainnet.base.org', 'https://base-rpc.publicnode.com', 'https://base.drpc.org'] as const;

/**
 * What this release trusts without asking anyone: Provian's statement keys and the
 * fee floor. A replaced key stays listed, so older receipts keep checking.
 */
export const RECEIPT_PINS: ReceiptPins = Object.freeze({
  keys: Object.freeze({ 'provian-commerce-2026-08a': 'E9YFP9c0ztzFMhdfEwkUN9IGimPHMFd3nH_kBPipdf0' }),
  minimumBurnAtomic: '5000000000000000000',
});

/** The SDK's fetch refuses private addresses. A browser's own rules apply here, so this one only keeps the request bare. */
const guardedFetcher = (): typeof fetch => (input, init) => fetch(input, { ...init, credentials: 'omit', referrerPolicy: 'no-referrer' });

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

export const browserReceiptCrypto: ReceiptCrypto = {
  recoverEip191(text, signature) {
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
    try {
      const v = parseInt(signature.slice(130), 16);
      const recovery = v === 27 || v === 28 ? v - 27 : v;
      if (recovery !== 0 && recovery !== 1) return null;
      const message = utf8Bytes(text);
      const prefix = utf8Bytes(`\x19Ethereum Signed Message:\n${message.length}`);
      const signed = new Uint8Array(prefix.length + message.length);
      signed.set(prefix);
      signed.set(message, prefix.length);
      const key = secp256k1.Signature.fromCompact(signature.slice(2, 130).toLowerCase())
        .addRecoveryBit(recovery).recoverPublicKey(keccak256Bytes(signed)).toRawBytes(false);
      return `0x${bytesToHexLower(keccak256Bytes(key.subarray(1)).subarray(12))}`;
    } catch {
      return null;
    }
  },
  verifyEd25519(signingInput, signatureB64url, jwkX) {
    try {
      return ed25519.verify(fromBase64Url(signatureB64url), utf8Bytes(signingInput), fromBase64Url(jwkX), { zip215: false });
    } catch {
      return false;
    }
  },
  decodeBase64Url: (value) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(fromBase64Url(value)),
};

const EVERY_CHECK: readonly ReceiptCheckName[] = [
  'receipt', 'owner_signature', 'provian_statement', 'acts', 'answers', 'burn_on_base', 'anchors_on_base',
];

/**
 * verified   — every check passed, the Base reads included.
 * confirming — nothing failed, and a day of work is not on Base yet.
 * failed     — a check failed.
 * unread     — nothing failed, and Base was not read. This is no verdict.
 */
export interface Outcome {
  readonly kind: 'verified' | 'confirming' | 'failed' | 'unread';
  readonly checks: readonly ReceiptCheck[];
  readonly report: ReceiptReport;
  /** The RPC that answered. */
  readonly rpc?: string;
}

/** `verified` is said only when each of the seven checks is there and passed. */
export function outcomeOf(report: ReceiptReport, rpc?: string): Outcome {
  const { checks, verdict } = report;
  const all = EVERY_CHECK.every((name) => checks.some((c) => c.check === name)) && checks.every((c) => c.result === 'pass');
  const kind = verdict === 'failed' || checks.some((c) => c.result === 'fail') ? 'failed'
    : verdict === 'verified' && all ? 'verified'
      : verdict === 'confirming' ? 'confirming' : 'unread';
  return { kind, checks, report, ...(rpc !== undefined ? { rpc } : {}) };
}

/** Every batch already carries its anchor, so a node that lacks one of them may only be behind. */
const fullyAnchored = (evidence: unknown): boolean =>
  (evidence as { batches: readonly { anchor?: unknown }[] }).batches.every((b) => b.anchor !== undefined);

/**
 * Run every check. What needs no network comes first, so a receipt that fails there never waits for
 * an RPC. Then each RPC is tried in turn until one gives a full answer.
 */
export async function checkReceipt(
  evidence: unknown,
  rpcs: readonly string[] = PUBLIC_BASE_RPCS,
  { pins = RECEIPT_PINS, fetchFn, timeoutMs = 12_000 }: { pins?: ReceiptPins; fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<Outcome> {
  let best = outcomeOf(await verifyReceiptEvidence(evidence, pins, browserReceiptCrypto, null));
  if (best.kind === 'failed') return best;
  for (const rpc of rpcs) {
    try {
      const outcome = outcomeOf(await verifyReceiptEvidence(evidence, pins, browserReceiptCrypto, receiptChainFrom(rpc, fetchFn, timeoutMs)), rpc);
      if (outcome.kind !== 'confirming' || !fullyAnchored(evidence)) return outcome;
      best = outcome;
    } catch {
      // This RPC gave no answer. That says nothing about the receipt, so ask the next one.
    }
  }
  return best;
}
