import { generateKeyPairSync, sign as signBytes } from 'crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import {
  actLeafOf, batchLeafOf, merkleProofOf, merkleRootOf, type ActRecord,
} from './meter-wire';
import { anchoredLeafOf, meterAnchorBatchIdOf } from './pe-export-wire';
import { verifyReceipt } from './receipt';
import {
  actPricingIsSealed, hideReceiptLines, receiptActsDigestOf, receiptDigestOf, receiptEmailCommitmentOf, receiptLinesRootOf,
  receiptRedactedDigestOf, receiptSealedDigestOf, receiptShapeError, receiptTextError,
  receiptSigningText, redactAct, verifyReceiptEvidence, RECEIPT_ANSWER_TYP, RECEIPT_EVIDENCE_SCHEMA, RECEIPT_ISS,
  RECEIPT_SCHEMA, RECEIPT_SPEC_URL, RECEIPT_STATEMENT_TYP,
  type Receipt, type ReceiptChain, type ReceiptDraft, type ReceiptPrivate, type RedactedAct, type ReceiptEvidence, type ReceiptLine, type ReceiptPins,
} from './receipt-wire';
import { nodeReceiptCrypto } from './receipt';
import { runActVerbCli, type ActDeps } from './act-verbs';

const owner = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const stranger = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const ISSUER = owner.address.toLowerCase();
const TOKEN = `0x${'ab'.repeat(20)}`;
const TX = `0x${'cd'.repeat(32)}`;
const FIVE = '5000000000000000000';
const T0 = 1_798_790_400_000;
const provian = generateKeyPairSync('ed25519');
const impostor = generateKeyPairSync('ed25519');
const JWK = provian.publicKey.export({ format: 'jwk' }) as { x: string };
const PINS: ReceiptPins = { keys: { k1: JWK.x }, minimumBurnAtomic: FIVE };

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
function jws(payload: unknown, typ: string, key = provian.privateKey, kid = 'k1'): string {
  const input = `${b64({ alg: 'EdDSA', kid, typ })}.${b64(payload)}`;
  return `${input}.${signBytes(null, Buffer.from(input), key).toString('base64url')}`;
}
const act = (i: number, type = 'agent_tool_orchestration'): ActRecord => ({
  pe_id: `pe_${i}`, pe_hash: i.toString(16).padStart(64, '0'), prev_hash: 'genesis',
  timestamp: T0 + i * 1000, action_type: type, pricing: { private_pricing: { schema: 'provian.private-pricing.v1', nonce: 'ab'.repeat(12), data: 'ff'.repeat(32) } },
});
const SEALED: ReceiptPrivate = { alg: 'A256GCM', iv: 'A'.repeat(16), ciphertext: 'B'.repeat(40) };
const salt = (n: number): string => n.toString(16).padStart(32, '0');

function baseReceipt(acts: readonly ActRecord[]): Receipt {
  const lines: ReceiptLine[] = [
    { n: 1, kind: 'work', witness: 'device', salt: salt(1), action_type: acts[0].action_type, count: acts.length,
      first_at_ms: acts[0].timestamp, last_at_ms: acts[acts.length - 1].timestamp,
      acts_digest: receiptActsDigestOf(acts.map((a) => a.pe_hash)), detail: { tools: ['claude-code'] } },
    { n: 2, kind: 'measure', witness: 'recorder', salt: salt(2), from_ms: T0, to_ms: T0 + 60_000, measures: { active_ms: 60_000, sessions: 1 } },
    { n: 3, kind: 'note', witness: 'owner', salt: salt(3) },
  ];
  return {
    schema: RECEIPT_SCHEMA, receipt_id: `rcp_${'0f'.repeat(16)}`, issuer: { kind: 'person', address: ISSUER },
    issued_at_ms: T0 + 100_000,
    scope: { kind: 'project', project_ref: `prj_${'9a'.repeat(16)}`, from_ms: T0, to_ms: T0 + 100_000 },
    lines, hidden: [], lines_root: receiptLinesRootOf(lines, []), private: SEALED,
  };
}

const hide = (r: Receipt, numbers: number[]): Receipt => {
  const { private: _sealed, ...draft } = r;
  return { ...hideReceiptLines(draft, numbers), private: SEALED };
};

interface Options { anchored?: boolean; receipt?: (r: Receipt) => Receipt; signer?: typeof owner; device?: string; redact?: boolean }
async function evidenceOf(options: Options = {}): Promise<ReceiptEvidence> {
  const acts = [act(1), act(2), act(3)];
  const other = act(9, 'coding_session'); // in the batch, not in the receipt
  const leaves = [...acts, other].map(actLeafOf);
  const batch = { device_id: options.device ?? 'dev_1', actor_id: 'user-1', seq: 1, batch_hash: 'be'.repeat(32), acts_root: merkleRootOf(leaves) };
  const receipt = (options.receipt ?? ((r) => r))(baseReceipt(acts));
  const digest = receiptDigestOf(receipt);
  const signature = await (options.signer ?? owner).signMessage({ message: receiptSigningText(receipt, TX) });
  return {
    schema: RECEIPT_EVIDENCE_SCHEMA, spec: RECEIPT_SPEC_URL, receipt, digest,
    signature: { scheme: 'eip191_secp256k1', address: ISSUER, value: signature },
    burn: { chain_id: 8453, token: TOKEN, tx_hash: TX, from: ISSUER, amount_atomic: FIVE },
    batches: [{ ...batch, ...(options.anchored === false ? {} : { anchor: {
      day: '2026-12-31', proof: [], merkle_root: `0x${anchoredLeafOf(batchLeafOf(batch)).replace(/^0x/, '')}` } }) }],
    acts: acts.map((a, i) => ({ n: 1, batch: 0, ...(options.redact ? { redacted: redactAct(a) } : { act: a }), act_proof: merkleProofOf(leaves, i) })),
    statement: jws({ iss: RECEIPT_ISS, receipt_id: receipt.receipt_id, digest, issuer: ISSUER, burn_tx: TX,
      burn_token: TOKEN, burn_atomic: FIVE, published_at_ms: T0 + 200_000, actor_id: 'user-1',
      redacted_digest: receiptRedactedDigestOf(options.redact ? acts.map(redactAct) : []) }, RECEIPT_STATEMENT_TYP),
    answers: [], keys: [{ kid: 'k1', ...JWK }],
  };
}

const word = (hex: string): string => hex.replace(/^0x/, '').padStart(64, '0');
function baseChain(evidence: ReceiptEvidence, over: Partial<{ amount: string; from: string; status: string; root: string; exists: boolean; missing: boolean }> = {}): ReceiptChain {
  const root = over.root ?? evidence.batches[0].anchor?.merkle_root ?? '00'.repeat(32);
  return {
    async ethCall(_to, data) {
      expect(data).toContain(word(meterAnchorBatchIdOf('2026-12-31')));
      return `0x${[root, '1', '6950', '1', over.exists === false ? '0' : '1'].map(word).join('')}`;
    },
    async getTransactionReceipt() {
      if (over.missing) return null;
      return {
        status: over.status ?? '0x1', from: over.from ?? ISSUER, to: TOKEN,
        logs: [{ address: TOKEN, data: `0x${word(BigInt(over.amount ?? FIVE).toString(16))}`, topics: [
          '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', `0x${word(ISSUER)}`, `0x${'0'.repeat(64)}`] }],
      };
    },
  };
}
const check = (e: unknown, chain: ReceiptChain | null) => verifyReceiptEvidence(e, PINS, nodeReceiptCrypto, chain);
const failed = async (e: unknown, chain: ReceiptChain | null) => {
  const report = await check(e, chain);
  expect(report.verdict).toBe('failed');
  return report.checks.filter((c) => c.result === 'fail').map((c) => c.reason);
};

describe('a receipt that is what it says', () => {
  it('is verified against Base, consistent without it and confirming before its anchor', async () => {
    const e = await evidenceOf();
    const report = await check(e, baseChain(e));
    expect(report.checks.map((c) => [c.check, c.result])).toEqual([
      ['receipt', 'pass'], ['owner_signature', 'pass'], ['provian_statement', 'pass'], ['acts', 'pass'],
      ['answers', 'pass'], ['burn_on_base', 'pass'], ['anchors_on_base', 'pass'],
    ]);
    expect(report.verdict).toBe('verified');
    expect((await check(e, null)).verdict).toBe('consistent');
    const early = await evidenceOf({ anchored: false });
    expect((await check(early, baseChain(early))).verdict).toBe('confirming');
  });

  it('survives a trip through a file and says how many lines are hidden', async () => {
    const e = await evidenceOf({ receipt: (r) => hide(r, [2, 3]) });
    const report = await check(JSON.parse(JSON.stringify(e)), baseChain(e));
    expect(report).toMatchObject({ verdict: 'verified', hidden_count: 2 });
    expect(JSON.stringify(e)).not.toContain('active_ms');
  });

  it('carries a client answer signed for this digest, once, with its sealed words', async () => {
    const e = await evidenceOf();
    const answer = { iss: RECEIPT_ISS, answer_id: 'ans_1', receipt_id: e.receipt.receipt_id, digest: e.digest, answer: 'questioned', lines: [1],
      email_commitment: receiptEmailCommitmentOf(' Client@Example.com ', salt(7)), sealed_digest: receiptSealedDigestOf(SEALED), answered_at_ms: T0 };
    expect(answer.email_commitment).toBe(receiptEmailCommitmentOf('client@example.com', salt(7)));
    const entry = (payload: object, typ = RECEIPT_ANSWER_TYP) => ({ statement: jws(payload, typ), sealed: SEALED });
    const ok = { ...e, answers: [entry(answer)] };
    expect((await check(ok, baseChain(e))).answers).toEqual([answer]);
    expect(await failed({ ...e, answers: [entry({ ...answer, digest: '00'.repeat(32) })] }, null)).toEqual(['answer_invalid']);
    // A statement can never stand in for an answer, whatever it holds.
    expect(await failed({ ...e, answers: [entry(answer, RECEIPT_STATEMENT_TYP)] }, null)).toEqual(['answer_invalid']);
    // Swapped words, a repeated answer and a list that is not a list are all refused.
    expect(await failed({ ...e, answers: [{ ...entry(answer), sealed: { ...SEALED, ciphertext: 'CCCC' } }] }, null)).toEqual(['answer_invalid']);
    expect(await failed({ ...e, answers: [entry(answer), entry(answer)] }, null)).toEqual(['answer_repeated']);
    expect(await failed({ ...e, answers: { 0: entry(answer) } }, null)).toEqual(['answers_malformed']);
  });

  it('shows an act whose inputs were readable by its leaf alone, and only as Provian stated it', async () => {
    const relayLine = (r: Receipt): Receipt => {
      const lines = r.lines.map((l) => (l.kind === 'work' ? { ...l, witness: 'relay' as const } : l));
      return { ...r, lines, lines_root: receiptLinesRootOf(lines, []) };
    };
    const e = await evidenceOf({ device: 'relay:user-1', redact: true, receipt: relayLine });
    expect((await check(e, baseChain(e))).verdict).toBe('verified');
    const acts = e.acts.map((a, i) => (i === 0 ? { ...a, redacted: { ...a.redacted as RedactedAct, action_type: 'coding_session' } } : a));
    expect(await failed({ ...e, acts }, null)).toContain('redacted_acts_mismatch');
    const clear = { ...act(1), pricing: { metadata: { repo: 'acme/secret' } } };
    expect([act(1), clear, { ...act(1), pricing: { ...act(1).pricing, metadata: {} } }, { ...act(1), pricing: { private_pricing: { repo: 'acme/secret' } } }].map(actPricingIsSealed))
      .toEqual([true, false, false, false]);
    expect(await failed({ ...e, acts: [{ ...e.acts[0], redacted: undefined, act: clear }, ...e.acts.slice(1)] }, null)).toContain('acts_malformed');
  });
});

describe('tampering is caught by name', () => {
  it('in the receipt', async () => {
    const e = await evidenceOf();
    const edit = (receipt: Partial<Receipt>) => ({ ...e, receipt: { ...e.receipt, ...receipt } });
    expect(await failed(edit({ issued_at_ms: 1 }), null)).toEqual(['digest_mismatch']);
    const lines = e.receipt.lines.map((l) => (l.kind === 'work' ? { ...l, count: 4 } : l));
    expect(await failed(edit({ lines }), null)).toEqual(['lines_root_mismatch']);
    // Dropping a line without saying it is hidden leaves an unexplained number.
    expect(await failed(edit({ lines: e.receipt.lines.slice(0, 1).concat(e.receipt.lines.slice(2)) }), null)).toEqual(['line_missing']);
  });

  it('in who signed, and for which burn', async () => {
    const e = await evidenceOf({ signer: stranger });
    expect(await failed(e, null)).toEqual(['signature_not_by_issuer']);
    const good = await evidenceOf();
    const moved = { ...good, burn: { ...good.burn, tx_hash: `0x${'ee'.repeat(32)}` } };
    expect(await failed(moved, null)).toContain('signature_not_by_issuer');
  });

  it('in the statement: an unpinned key in the file is not trusted', async () => {
    const e = await evidenceOf();
    const payload = JSON.parse(Buffer.from(e.statement.split('.')[1], 'base64url').toString()) as object;
    const x = (impostor.publicKey.export({ format: 'jwk' }) as { x: string }).x;
    const forged = { ...e, statement: jws(payload, RECEIPT_STATEMENT_TYP, impostor.privateKey, 'k2'), keys: [{ kty: 'OKP', crv: 'Ed25519', kid: 'k2', x }] };
    expect(await failed(forged, null)).toEqual(['evidence_key_not_trusted']);
    expect(await failed({ ...forged, keys: e.keys }, null)).toContain('statement_invalid');
    expect(await failed({ ...e, statement: jws(payload, RECEIPT_STATEMENT_TYP, impostor.privateKey) }, null)).toContain('statement_invalid');
  });

  it('in the acts', async () => {
    const e = await evidenceOf();
    const acts = (f: (a: ReceiptEvidence['acts'][number], i: number) => unknown) => ({ ...e, acts: e.acts.map(f) });
    expect(await failed({ ...e, acts: e.acts.slice(1) }, null)).toContain('act_count_mismatch');
    expect(await failed({ ...e, acts: [e.acts[0], e.acts[0], e.acts[2]] }, null)).toContain('act_repeated');
    expect(await failed(acts((a) => ({ ...a, act: { ...a.act as ActRecord, timestamp: (a.act as ActRecord).timestamp + 1 } })), null)).toContain('act_not_in_batch');
    expect(await failed(acts((a) => ({ ...a, n: 2 })), null)).toContain('act_on_wrong_line');
    expect(await failed({ ...e, batches: [{ ...e.batches[0], actor_id: 'user-2' }] }, null)).toContain('act_of_another_account');
  });

  it('on Base', async () => {
    const e = await evidenceOf();
    // Provian signed for this burn, so a node that does not have it is behind: no verdict.
    await expect(check(e, baseChain(e, { missing: true }))).rejects.toThrow('base_rpc_unavailable');
    expect(await failed(e, baseChain(e, { status: '0x0' }))).toEqual(['burn_reverted']);
    expect(await failed(e, baseChain(e, { from: stranger.address }))).toEqual(['burn_not_by_issuer']);
    expect(await failed(e, baseChain(e, { amount: '4999999999999999999' }))).toEqual(['burn_amount_mismatch']);
    expect(await failed(e, baseChain(e, { root: '77'.repeat(32) }))).toEqual(['anchor_not_on_base']);
    expect((await check(e, baseChain(e, { exists: false }))).verdict).toBe('confirming');
  });

  it('a burn below the fee fails even without a chain read', async () => {
    const e = await evidenceOf();
    expect(await failed({ ...e, burn: { ...e.burn, amount_atomic: '1' } }, null)).toContain('burn_malformed');
  });
});

describe('a file built to mislead', () => {
  it('a witness the evidence contradicts is refused', async () => {
    const as = (witness: 'chain' | 'hardware' | 'relay') => (r: Receipt): Receipt => {
      const lines = r.lines.map((l) => (l.kind === 'work' ? { ...l, witness } : l));
      return { ...r, lines, lines_root: receiptLinesRootOf(lines, []) };
    };
    for (const w of ['chain', 'hardware', 'relay'] as const) {
      expect(await failed(await evidenceOf({ receipt: as(w) }), null)).toContain('act_witness_mismatch');
    }
    expect(await failed(await evidenceOf({ device: 'relay:user-1' }), null)).toContain('act_witness_mismatch');
  });

  it('nothing unchecked rides along', async () => {
    const e = await evidenceOf();
    expect(await failed({ ...e, client: 'Acme Corp' }, null)).toEqual(['evidence_field_unknown']);
    expect(await failed({ ...e, spec: undefined }, null)).toEqual(['evidence_field_unknown']);
    expect(await failed({ ...e, keys: [{ kid: 'k1', note: 'Acme' }] }, null)).toEqual(['evidence_keys_malformed']);
    expect(await failed({ ...e, keys: [{ ...e.keys[0], kid: 'Approved by Acme Corp' }] }, null)).toEqual(['evidence_key_not_trusted']);
    expect(await failed({ ...e, signature: { ...e.signature, address: stranger.address.toLowerCase() } }, null)).toEqual(['signature_not_by_issuer']);
    expect(await failed({ ...e, batches: [{ ...e.batches[0], anchor: { ...e.batches[0].anchor, tx_hash: '0xforged' } }] }, null)).toContain('acts_malformed');
    expect((await check({ ...e, digest: '00'.repeat(32) }, null)).hidden_count).toBeNull();
  });

  it('extra batches are refused, and one day is read from Base once', async () => {
    const e = await evidenceOf();
    expect(await failed({ ...e, batches: [e.batches[0], e.batches[0]] }, null)).toContain('batch_repeated');
    expect(await failed({ ...e, batches: [e.batches[0], { ...e.batches[0], seq: 2, anchor: undefined }] }, null)).toContain('batch_unused');
    let reads = 0;
    const chain = baseChain(e);
    await check(e, { ...chain, ethCall: async (to, data) => { reads += 1; return chain.ethCall(to, data); } });
    expect(reads).toBe(1);
  });

  it('a malformed file fails; it never throws', async () => {
    const e = await evidenceOf();
    let deep: unknown = 1;
    for (let i = 0; i < 20_000; i += 1) deep = [deep];
    const anchor = e.batches[0].anchor;
    const files = [
      { ...e, acts: [null] }, { ...e, batches: [null] }, { ...e, batches: [e.batches[0], null] }, { ...e, answers: [null] }, { ...e, burn: null },
      ...[null, { ...anchor, day: 'x' }, { ...anchor, segment: null }, { ...anchor, proof: ['zz'] }, { ...anchor, proof: 5 }]
        .map((a) => ({ ...e, batches: [{ ...e.batches[0], anchor: a }] })),
      { ...e, acts: e.acts.map((a) => ({ ...a, act: { ...a.act, pricing: { private_pricing: deep } } })) },
      { ...e, receipt: { ...e.receipt, private: deep } }, { ...e, digest: deep }, { ...e, statement: 7 }, { ...e, signature: null },
    ];
    for (const file of files) expect((await check(file, null)).verdict).toBe('failed');
    expect(files).toHaveLength(15);
  });
});

describe('what a receipt may hold', () => {
  const receipt = baseReceipt([act(1)]);
  const withLine = (line: object): unknown => ({ ...receipt, lines: [line] });
  it.each([
    ['a note that claims another witness', { n: 1, kind: 'note', witness: 'device', salt: salt(1) }, 'note_malformed'],
    ['a measure that claims to be anchored', { ...receipt.lines[1], n: 1, witness: 'chain' }, 'measure_malformed'],
    ['work the owner vouches for', { ...receipt.lines[0], witness: 'owner' }, 'work_malformed'],
    ['text outside the private part', { n: 1, kind: 'note', witness: 'owner', salt: salt(1), text: 'Acme' }, 'note_malformed'],
    ['work outside its scope', { ...receipt.lines[0], first_at_ms: 1 }, 'line_outside_scope'],
  ])('refuses %s', (_name, line, reason) => {
    expect(receiptShapeError(withLine(line))).toBe(reason);
  });

  it('refuses a field it does not know, so a name cannot ride along in the clear', () => {
    expect(receiptShapeError({ ...receipt, project_name: 'Acme' })).toBe('field_unknown');
    expect(receiptShapeError(receipt)).toBeNull();
    expect(receiptShapeError({ ...receipt, private: null })).toBe('private_malformed');
  });

  it('stays small enough to publish in one request', () => {
    const lines = Array.from({ length: 400 }, (_, i) => ({ n: i + 1, kind: 'measure', witness: 'recorder', salt: salt(i + 1), from_ms: T0, to_ms: T0 + 1, measures: { active_ms: 1 },
      tools: Array.from({ length: 20 }, () => 'x'.repeat(60)) })) as unknown as ReceiptLine[];
    expect(receiptShapeError({ ...receipt, lines, lines_root: receiptLinesRootOf(lines, []) })).toBe('receipt_too_large');
  });

  it('takes any act type the meter takes', () => {
    const typed = (action_type: string) => {
      const lines = [{ ...receipt.lines[0], action_type }] as ReceiptLine[];
      return receiptShapeError({ ...receipt, lines, lines_root: receiptLinesRootOf(lines, []) });
    };
    expect([typed('My_Type'), typed('a'.repeat(128)), typed('a'.repeat(129)), typed('')]).toEqual([null, null, 'work_malformed', 'work_malformed']);
  });

  it('hides lines before the private part is written, so a hidden note cannot stay in it', () => {
    const { private: _sealed, ...draft } = receipt;
    expect(() => hideReceiptLines(receipt as ReceiptDraft, [3])).toThrow('receipt_already_sealed');
    const text = { project: 'Acme', notes: { 3: 'why it took a week' } };
    expect(receiptTextError(draft, text)).toBeNull();
    expect(receiptTextError(hideReceiptLines(draft, [3]), text)).toBe('note_without_line');
    expect(receiptTextError(draft, { ...text, email: 'x' })).toBe('private_text_malformed');
  });
});

describe('reading Base', () => {
  const rpc = (reply: (method: string) => unknown): typeof fetch => (async (_url: unknown, init?: RequestInit) => {
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...(reply(method) as object) }));
  }) as typeof fetch;

  it('an RPC that cannot answer throws: a network fault is never a failed receipt', async () => {
    const e = await evidenceOf();
    const down = rpc(() => ({ error: { message: 'rate limited' } }));
    await expect(verifyReceipt(e, { pins: PINS, fetchFn: down, rpcUrl: 'https://mainnet.base.org' })).rejects.toThrow('base_rpc_unavailable');
    const wrong = rpc(() => ({ result: '0x1' }));
    await expect(verifyReceipt(e, { pins: PINS, fetchFn: wrong, rpcUrl: 'https://mainnet.base.org' })).rejects.toThrow('base_rpc_wrong_chain');
    for (const [receiptReply, callReply] of [[{}, '0x'], [null, '0x'], [{ status: '0x1', from: ISSUER, to: TOKEN, logs: [] }, null]] as const) {
      const odd = rpc((method) => ({ result: method === 'eth_chainId' ? '0x2105' : method === 'eth_call' ? callReply : receiptReply }));
      const early = verifyReceipt(e, { pins: PINS, fetchFn: odd, rpcUrl: 'https://mainnet.base.org' });
      await expect(early).rejects.toThrow('base_rpc_unavailable');
    }
  });
});

describe('receipt-check', () => {
  const run = async (e: ReceiptEvidence, chain: ReceiptChain | null): Promise<{ code: number; out: Record<string, unknown> }> => {
    let out = '';
    const deps = { env: {}, loadAgent: () => { throw new Error('needs no agent'); },
      checkReceipt: async (file: string) => ({ file, ...await check(e, chain) }) } as unknown as ActDeps;
    const code = await runActVerbCli('receipt-check', ['r.json'], deps, { stdout: (line) => { out += line; } });
    return { code, out: JSON.parse(out) as Record<string, unknown> };
  };

  it('needs no agent and exits 0, 3, 1 or 4 for verified, confirming, failed and unavailable', async () => {
    const e = await evidenceOf();
    expect(await run(e, baseChain(e))).toMatchObject({ code: 0, out: { status: 'ok', verdict: 'verified' } });
    const early = await evidenceOf({ anchored: false });
    expect(await run(early, baseChain(early))).toMatchObject({ code: 3, out: { status: 'incomplete', verdict: 'confirming' } });
    expect(await run(e, baseChain(e, { status: '0x0' }))).toMatchObject({ code: 1, out: { status: 'error', verdict: 'failed' } });
    expect(await run(e, null)).toMatchObject({ code: 3, out: { status: 'incomplete', verdict: 'consistent' } });
    // An outage is not a verdict, and a script can tell it from a failed receipt.
    const outage = await run(e, baseChain(e, { missing: true }));
    expect(outage).toMatchObject({ code: 4, out: { status: 'unavailable' } });
    expect(outage.out.verdict).toBeUndefined();
  });
});
