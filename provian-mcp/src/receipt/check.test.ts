/** The MCP's receipt check gives the published verifier's answer. */
import { generateKeyPairSync, sign } from 'crypto';
import { Wallet } from 'ethers';
import { describe, expect, it } from 'vitest';
import { RECEIPT_PINS as SDK_PINS, verifyReceipt } from '../../../provian-agent-sdk/src/receipt';
import { checkReceiptEvidence, RECEIPT_PINS } from './check';
import {
  receiptDigestOf, receiptLinesRootOf, receiptRedactedDigestOf, receiptSigningText, RECEIPT_EVIDENCE_SCHEMA, RECEIPT_ISS, RECEIPT_SCHEMA, RECEIPT_SPEC_URL,
  RECEIPT_STATEMENT_TYP, type Receipt, type ReceiptChain, type ReceiptLine,
} from './receipt-wire';

const owner = new Wallet(`0x${'11'.repeat(32)}`);
const ADDRESS = owner.address.toLowerCase();
const TX = `0x${'cd'.repeat(32)}`;
const TOKEN = `0x${'ab'.repeat(20)}`;
const T0 = 1_798_790_400_000;
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const { x } = publicKey.export({ format: 'jwk' }) as { x: string };
const pins = { keys: { k1: x }, minimumBurnAtomic: SDK_PINS.minimumBurnAtomic };

async function evidence(signer = owner): Promise<Record<string, unknown>> {
  const lines: ReceiptLine[] = [{ n: 1, kind: 'note', witness: 'owner', salt: '01'.repeat(16) }];
  const receipt: Receipt = {
    schema: RECEIPT_SCHEMA, receipt_id: `rcp_${'0f'.repeat(16)}`, issuer: { kind: 'agent', address: ADDRESS }, issued_at_ms: T0, scope: { kind: 'range', from_ms: T0 - 1, to_ms: T0 },
    lines, hidden: [], lines_root: receiptLinesRootOf(lines, []), private: { alg: 'A256GCM', iv: 'A'.repeat(16), ciphertext: 'B'.repeat(40) },
  };
  const digest = receiptDigestOf(receipt);
  const encode = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  const input = `${encode({ alg: 'EdDSA', kid: 'k1', typ: RECEIPT_STATEMENT_TYP })}.${encode({
    iss: RECEIPT_ISS, receipt_id: receipt.receipt_id, digest, issuer: ADDRESS, burn_tx: TX, burn_token: TOKEN, burn_atomic: pins.minimumBurnAtomic,
    published_at_ms: T0, actor_id: 'agent_me', redacted_digest: receiptRedactedDigestOf([]),
  })}`;
  return {
    schema: RECEIPT_EVIDENCE_SCHEMA, spec: RECEIPT_SPEC_URL, receipt, digest,
    signature: { scheme: 'eip191_secp256k1', address: ADDRESS, value: await signer.signMessage(receiptSigningText(receipt, TX)) },
    burn: { chain_id: 8453, token: TOKEN, tx_hash: TX, from: ADDRESS, amount_atomic: pins.minimumBurnAtomic },
    batches: [], acts: [], statement: `${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`, answers: [], keys: [{ kty: 'OKP', crv: 'Ed25519', x, kid: 'k1' }],
  };
}
const topic = (address: string): string => `0x${address.slice(2).padStart(64, '0')}`;
const base = (from = ADDRESS): ReceiptChain => ({
  ethCall: async () => { throw new Error('no batch to look up'); },
  getTransactionReceipt: async () => ({
    status: '0x1', from, to: TOKEN, logs: [{ address: TOKEN, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', topic(from), `0x${'0'.repeat(64)}`], data: `0x${BigInt(pins.minimumBurnAtomic).toString(16).padStart(64, '0')}` }],
  }),
});

describe('checkReceiptEvidence', () => {
  it('trusts exactly what the published verifier trusts', () => {
    expect(RECEIPT_PINS).toEqual(SDK_PINS);
  });

  it('agrees with the published verifier on a good receipt', async () => {
    const good = await evidence();
    const mine = await checkReceiptEvidence(good, { chain: null, pins });
    expect(mine).toEqual(await verifyReceipt(good, { offline: true, pins }));
    expect(mine.verdict).toBe('consistent');
    expect((await checkReceiptEvidence(good, { chain: base(), pins })).verdict).toBe('verified');
  });

  it('RED: another signer, another burner, an untrusted key and a changed line all fail', async () => {
    const good = await evidence();
    const receipt = good.receipt as Receipt;
    const cases: [Record<string, unknown>, Parameters<typeof checkReceiptEvidence>[1]][] = [
      [await evidence(new Wallet(`0x${'22'.repeat(32)}`)), { chain: null, pins }],
      [good, { chain: base(`0x${'33'.repeat(20)}`), pins }],
      [good, { chain: null }],
      [{ ...good, receipt: { ...receipt, lines: [{ ...receipt.lines[0], salt: '02'.repeat(16) }] } }, { chain: null, pins }],
    ];
    for (const [given, options] of cases) expect((await checkReceiptEvidence(given, options)).verdict).toBe('failed');
  });
});
