/**
 * — the PE Archive wire, SDK side. Rebuilds the relay's pinned vector byte for byte
 * (`docs/audit/pe-archive-wire-vectors.json`) with this package's own sealed box, and opens the
 * relay-pinned bytes with the owner's and the linked human's keys — a part sealed by any of the
 * three packages opens on the others.
 */
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { x25519 } from '@noble/curves/ed25519';
import {
  buildArchiveEntries,
  bytesToB64u,
  openArchivePart,
  parseArchivePart,
  sealArchivePart,
  archiveLineIsUploadStep,
  planArchiveUpload,
  splitArchiveUploadStep,
  utf8ByteLength,
  type ArchiveBatchInput,
  type ArchiveUploadStep,
} from './pe-archive-wire';
import { actRecordOf, actsRootOf, batchLeafOf, METER_GENESIS_PREV_HASH, peHashOf, PE_V2_SCHEMA, utf8Bytes, type PeV2 } from './meter-wire';

const V = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../docs/audit/pe-archive-wire-vectors.json'), 'utf8')) as { sha256: string; line: string };

function vectorRandom(): (n: number) => Uint8Array {
  let call = 0;
  return (n: number) => {
    call += 1;
    const out = new Uint8Array(n);
    for (let j = 0; j < n; j++) out[j] = (call * 7 + j * 13 + 5) & 0xff;
    return out;
  };
}
const OWNER_SECRET = new Uint8Array(32).fill(0x11);
const HUMAN_SECRET = new Uint8Array(32).fill(0x22);
const STRANGER_SECRET = new Uint8Array(32).fill(0x33);
const pubOf = (secret: Uint8Array): string => bytesToB64u(x25519.getPublicKey(secret));

function vectorBatch(): ArchiveBatchInput {
  const pes: (PeV2 & { pe_hash: string })[] = [];
  let prev = METER_GENESIS_PREV_HASH;
  for (let i = 0; i < 3; i++) {
    const body: PeV2 = {
      schema: PE_V2_SCHEMA, pe_id: `pe_vector_${i}`, device_id: 'dev_vector', prev_hash: prev,
      timestamp: 1_790_000_000_000 + i, action_type: 'coding_session', attestation_depth: 'software',
      description: `vector ${i} — ünïcødé ✓`,
    };
    const pe = { ...body, pe_hash: peHashOf(body) };
    pes.push(pe);
    prev = pe.pe_hash;
  }
  const actsRoot = actsRootOf(pes.map(actRecordOf));
  const batchHash = 'ab'.repeat(32);
  return {
    device_id: 'dev_vector', actor_id: 'agent_vector', seq: 1, batch_hash: batchHash, acts_root: actsRoot,
    batch_leaf: batchLeafOf({ device_id: 'dev_vector', actor_id: 'agent_vector', seq: 1, batch_hash: batchHash, acts_root: actsRoot }),
    first_index: 0, pes,
    anchor: {
      day: '2026-10-03', anchor_batch_id: `0x${'cd'.repeat(32)}`, leaf_index: 0, proof: [`0x${'ef'.repeat(32)}`],
      merkle_root: `0x${'12'.repeat(32)}`, tx_hash: `0x${'34'.repeat(32)}`,
    },
  };
}

describe('PE Archive wire (SDK)', () => {
  it('GREEN: rebuilds the relay-pinned vector byte for byte', () => {
    const { entries, refs } = buildArchiveEntries('2026-10-03', [vectorBatch()], '0x889a59a8');
    const part = sealArchivePart({
      wallet: 'aw_vector', day: '2026-10-03', device_id: 'dev_vector', part: 0, entries, refs,
      recipients: [{ party_id: 'aw_vector', pubkey_b64u: pubOf(OWNER_SECRET) }, { party_id: 'hw_vector', pubkey_b64u: pubOf(HUMAN_SECRET) }],
      randomBytes: vectorRandom(),
    });
    expect(part.line).toBe(V.line);
    expect(part.sha256).toBe(V.sha256);
  });

  it('GREEN: opens the relay-pinned bytes with the owner key and the linked human key', () => {
    const parsed = parseArchivePart(utf8Bytes(V.line));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    for (const secret of [OWNER_SECRET, HUMAN_SECRET]) {
      const opened = openArchivePart(parsed.header, secret);
      expect(opened.ok).toBe(true);
      if (opened.ok) expect(opened.payload.entries).toHaveLength(3);
    }
  });

  it('RED: a stranger key opens nothing', () => {
    const parsed = parseArchivePart(utf8Bytes(V.line));
    if (!parsed.ok) throw new Error('vector did not parse');
    expect(openArchivePart(parsed.header, STRANGER_SECRET)).toEqual({ ok: false, error: 'key_box_unopenable' });
  });
});

describe('planning what a device still has to upload', () => {
  /** A batch with one tiny PE; only `seq` matters to the planner's bookkeeping. */
  const batch = (seq: number): ArchiveBatchInput => ({
    device_id: 'dev_x', actor_id: 'a', seq, batch_hash: 'h', acts_root: 'r', batch_leaf: 'l', first_index: seq,
    pes: [], anchor: { day: '2026-12-07', anchor_batch_id: '0x0', leaf_index: 0, proof: [], merkle_root: '0x0', tx_hash: null },
  });
  const seqs = (steps: readonly ArchiveUploadStep[]): [number, number[]][] => steps.map((s) => [s.part, s.batches.map((b) => b.seq)]);

  it('plans only the batches no held part covers, numbered after the held parts', () => {
    const all = [1, 2, 3, 4, 5].map(batch);
    expect(seqs(planArchiveUpload(all, []))).toEqual([[0, [1, 2, 3, 4, 5]]]);
    expect(seqs(planArchiveUpload(all, [{ part: 0, batches: [{ seq: 1 }, { seq: 2 }] }]))).toEqual([[1, [3, 4, 5]]]);
    // Held part numbers need not be contiguous: the next part follows the highest one.
    expect(seqs(planArchiveUpload(all, [{ part: 3, batches: [{ seq: 5 }] }]))).toEqual([[4, [1, 2, 3, 4]]]);
    expect(planArchiveUpload(all, [{ part: 0, batches: all.map((b) => ({ seq: b.seq })) }])).toEqual([]);
    // A small plan size gives one batch to a part.
    expect(seqs(planArchiveUpload(all, [], 1))).toEqual([[0, [1]], [1, [2]], [2, [3]], [3, [4]], [4, [5]]]);
  });

  it('splits a step in two and renumbers the steps after it; a one-batch step cannot be split', () => {
    const steps: ArchiveUploadStep[] = [{ part: 2, batches: [1, 2, 3].map(batch) }, { part: 3, batches: [4].map(batch) }];
    expect(seqs(splitArchiveUploadStep(steps, 0)!)).toEqual([[2, [1, 2]], [3, [3]], [4, [4]]]);
    expect(splitArchiveUploadStep(steps, 1)).toBeNull();
    expect(splitArchiveUploadStep(steps, 5)).toBeNull();
  });

  it('utf8ByteLength counts what a UTF-8 encoder writes', () => {
    const texts = ['', 'abc', 'é', '日本語', 'a😀b', 'x\n', '\ud800', '\ud800é', '\ud800\ud800', '\udc00a', 'a\udfff', '\ud83d\ude00\ud83d'];
    for (const text of texts) expect(utf8ByteLength(text)).toBe(new TextEncoder().encode(text).length);
    // CONTROL: the list holds a high surrogate that is not followed by a low one, the case a
    // pair-only count gets wrong (4 bytes where the encoder writes 3 + 2).
    expect(new TextEncoder().encode('\ud800é').length).toBe(5);
  });

  it('a kept line is the step only when it fits, carries the part number and covers exactly its batches', () => {
    const step: ArchiveUploadStep = { part: 1, batches: [3, 4].map(batch) };
    const line = (part: number, batchSeqs: number[], pad = ''): string => `${JSON.stringify({ part, batches: batchSeqs.map((seq) => ({ seq })), pad })}\n`;
    expect(archiveLineIsUploadStep(line(1, [3, 4]), step)).toBe(true);
    expect(archiveLineIsUploadStep(line(0, [3, 4]), step)).toBe(false); // another part number
    expect(archiveLineIsUploadStep(line(1, [3, 4, 5]), step)).toBe(false); // more batches
    expect(archiveLineIsUploadStep(line(1, [3]), step)).toBe(false); // fewer batches
    expect(archiveLineIsUploadStep(line(1, [4, 3]), step)).toBe(false); // another order
    expect(archiveLineIsUploadStep(line(1, [3, 4], 'x'.repeat(200)), step, 100)).toBe(false); // larger than one upload
    expect(archiveLineIsUploadStep(line(1, [3, 4]).slice(0, -1), step)).toBe(false); // not a whole line
    expect(archiveLineIsUploadStep('not json\n', step)).toBe(false);
  });
});
