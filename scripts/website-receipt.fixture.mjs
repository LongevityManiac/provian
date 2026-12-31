// One whole work receipt with its evidence, signed by keys made here, for the receipt page's tests
// and for looking at the page locally. Built with the SDK's own format code.
import { createCipheriv, generateKeyPairSync, randomBytes, sign as signBytes } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3';
import { secp256k1 } from '@noble/curves/secp256k1';

// Loaded by address, so the app's own type check does not take in the SDK.
const sdk = (path) => import(new URL(`../provian-agent-sdk/src/${path}.ts`, import.meta.url).href);
const { actLeafOf, batchLeafOf, merkleProofOf, merkleRootOf } = await sdk('meter-wire');
const { anchoredLeafOf } = await sdk('pe-export-wire');
const {
  hideReceiptLines, receiptActsDigestOf, receiptAnswerAad, receiptDigestOf, receiptEmailCommitmentOf, receiptLinesRootOf,
  receiptRedactedDigestOf, receiptSealedDigestOf, receiptSigningText, RECEIPT_ANSWER_TYP, RECEIPT_EVIDENCE_SCHEMA, RECEIPT_ISS,
  RECEIPT_SCHEMA, RECEIPT_SPEC_URL, RECEIPT_STATEMENT_TYP,
} = await sdk('receipt-wire');

const OWNER = '11'.repeat(32);
const keccak = (data) => Buffer.from(keccak_256(data));
export const ISSUER = `0x${keccak(secp256k1.getPublicKey(OWNER, false).slice(1)).subarray(12).toString('hex')}`;
export const ID = `rcp_${'0f'.repeat(16)}`;
export const LINK_KEY = Buffer.alloc(32, 7).toString('base64url');
export const TX = `0x${'cd'.repeat(32)}`;
const TOKEN = `0x${'ab'.repeat(20)}`;
const FIVE = 5n * 10n ** 18n;
const T0 = Date.UTC(2026, 11, 30, 14);
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const provian = generateKeyPairSync('ed25519');
export const PROVIAN_X = provian.publicKey.export({ format: 'jwk' }).x;
/** What a reader pins, with this fixture's key in place of Provian's. */
export const pinsFor = (kid = 'k1') => ({ keys: { [kid]: PROVIAN_X }, minimumBurnAtomic: String(FIVE) });

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
export function jws(payload, typ, kid = 'k1') {
  const input = `${b64({ alg: 'EdDSA', kid, typ })}.${b64(payload)}`;
  return `${input}.${signBytes(null, Buffer.from(input), provian.privateKey).toString('base64url')}`;
}
/** Node's own AES-GCM, so the page's decryption is checked against another implementation. */
export function seal(value, aad) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(LINK_KEY, 'base64url'), iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]);
  return { alg: 'A256GCM', iv: iv.toString('base64url'), ciphertext: data.toString('base64url') };
}
function ownerSignature(text) {
  const signed = secp256k1.sign(keccak(Buffer.from(`\x19Ethereum Signed Message:\n${Buffer.byteLength(text)}${text}`)), OWNER);
  return `0x${signed.toCompactHex()}${(27 + signed.recovery).toString(16)}`;
}

export const NAMES = {
  title: 'December delivery', project: 'Harbor booking site', client: 'Northwind Travel', milestone: 'Booking flow live',
  notes: { 4: 'The calendar now holds a room for ten minutes while a guest pays.' },
};

export function answerEntry(receipt, { answer = 'approved', email = 'client@example.com', written = email, text, lines, kid } = {}) {
  const email_salt = randomBytes(16).toString('hex');
  const sealed = seal({ email: written, email_salt, ...(text ? { text } : {}) }, receiptAnswerAad(receipt.receipt_id));
  return {
    sealed,
    statement: jws({
      iss: RECEIPT_ISS, answer_id: `ans_${randomBytes(16).toString('hex')}`, receipt_id: receipt.receipt_id, digest: receiptDigestOf(receipt),
      answer, ...(lines ? { lines } : {}), email_commitment: receiptEmailCommitmentOf(email, email_salt),
      sealed_digest: receiptSealedDigestOf(sealed), answered_at_ms: T0 + 90_000_000,
    }, RECEIPT_ANSWER_TYP, kid),
  };
}

/** Lines: device work, relay work, recorder figures, a note, and one hidden note. */
export function evidence({ anchored = true, answers = () => [], kid = 'k1' } = {}) {
  const act = (i, action_type) => ({
    pe_id: `pe_${i}`, pe_hash: i.toString(16).padStart(64, '0'), prev_hash: 'genesis', timestamp: T0 + i * 600_000, action_type,
    pricing: { private_pricing: { schema: 'provian.private-pricing.v1', nonce: 'ab'.repeat(12), data: 'ff'.repeat(32) } },
  });
  const groups = [
    { n: 1, witness: 'device', device: 'dev_1', acts: Array.from({ length: 12 }, (_, i) => act(i + 1, 'agent_tool_orchestration')),
      detail: { tools: ['claude-code'], models: ['claude-opus-5-6'], measures: { output_tokens: 48210 } } },
    { n: 2, witness: 'relay', device: 'relay:github', acts: [act(20, 'code_commit'), act(21, 'code_commit')] },
  ];
  const work = groups.map(({ n, witness, acts, detail }) => ({
    n, kind: 'work', witness, salt: String(n).padStart(32, '0'), action_type: acts[0].action_type, count: acts.length,
    first_at_ms: acts[0].timestamp, last_at_ms: acts.at(-1).timestamp, acts_digest: receiptActsDigestOf(acts.map((a) => a.pe_hash)),
    ...(detail ? { detail } : {}),
  }));
  const lines = [
    ...work,
    { n: 3, kind: 'measure', witness: 'recorder', salt: '3'.padStart(32, '0'), from_ms: T0, to_ms: T0 + 20_000_000,
      measures: { active_ms: 11_520_000, sessions: 4, commits: 2, files_changed: 17, directed_share_bps: 6250 } },
    { n: 4, kind: 'note', witness: 'owner', salt: '4'.padStart(32, '0') },
    { n: 5, kind: 'note', witness: 'owner', salt: '5'.padStart(32, '0') },
  ];
  const receipt = {
    ...hideReceiptLines({
      schema: RECEIPT_SCHEMA, receipt_id: ID, issuer: { kind: 'person', address: ISSUER }, issued_at_ms: T0 + 86_400_000,
      scope: { kind: 'milestone', project_ref: `prj_${'9a'.repeat(16)}`, milestone_ref: `mil_${'9b'.repeat(16)}`, from_ms: T0, to_ms: T0 + 86_000_000 },
      lines, hidden: [], lines_root: receiptLinesRootOf(lines, []),
    }, [5]),
    private: seal(NAMES, ID),
  };
  const digest = receiptDigestOf(receipt);
  const batches = groups.map(({ device, acts }, i) => ({
    device_id: device, actor_id: 'user-1', seq: 1, batch_hash: `b${i}`.repeat(32), acts_root: merkleRootOf(acts.map(actLeafOf)),
  }));
  return {
    schema: RECEIPT_EVIDENCE_SCHEMA, spec: RECEIPT_SPEC_URL, receipt, digest,
    signature: { scheme: 'eip191_secp256k1', address: ISSUER, value: ownerSignature(receiptSigningText(receipt, TX)) },
    burn: { chain_id: 8453, token: TOKEN, tx_hash: TX, from: ISSUER, amount_atomic: String(FIVE) },
    batches: batches.map((b, i) => (anchored
      ? { ...b, anchor: { day: `2026-12-3${i}`, proof: [], merkle_root: `0x${anchoredLeafOf(batchLeafOf(b)).replace(/^0x/, '')}` } } : b)),
    acts: groups.flatMap(({ n, acts }, batch) => acts.map((a, i) => ({ n, batch, act: a, act_proof: merkleProofOf(acts.map(actLeafOf), i) }))),
    statement: jws({
      iss: RECEIPT_ISS, receipt_id: ID, digest, issuer: ISSUER, burn_tx: TX, burn_token: TOKEN, burn_atomic: String(FIVE),
      published_at_ms: T0 + 86_500_000, actor_id: 'user-1', redacted_digest: receiptRedactedDigestOf([]),
    }, RECEIPT_STATEMENT_TYP, kid),
    answers: answers(receipt), keys: [{ kty: 'OKP', crv: 'Ed25519', kid, x: PROVIAN_X }],
  };
}

/** What a Base node says about this evidence. */
export function baseReply(e, { method, params }) {
  const word = (hex) => hex.replace(/^0x/, '').padStart(64, '0');
  if (method === 'eth_chainId') return '0x2105';
  if (method === 'eth_getTransactionReceipt') {
    return params[0] !== TX ? null : { status: '0x1', from: ISSUER, to: TOKEN, logs: [{
      address: TOKEN, data: `0x${word(FIVE.toString(16))}`, topics: [TRANSFER, `0x${word(ISSUER)}`, `0x${'0'.repeat(64)}`] }] };
  }
  const batch = e.batches.find((b) => b.anchor && params[0].data.endsWith(anchorIdOf(b.anchor.day)));
  return `0x${[batch?.anchor.merkle_root ?? '0', '1', '6950', '1', batch ? '1' : '0'].map(word).join('')}`;
}
const anchorIdOf = (day) => keccak(Buffer.concat([Buffer.from([0xff]), Buffer.from(`provian:daily-pe-anchor:v1:meter:${day}`)])).toString('hex');
