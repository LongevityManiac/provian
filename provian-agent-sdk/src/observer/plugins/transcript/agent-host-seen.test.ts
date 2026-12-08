import { describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SeenBlobs, SEEN_LAYER_REFS } from './agent-host-seen';

const ref = (s: string): string => createHash('sha256').update(s).digest('hex');

describe('SeenBlobs: every blob indexed, kept for good, its false matches bounded however many', () => {
  it('knows what it was given, not what it was not; a layer is added as each fills, and false matches stay rare', () => {
    const seen = new SeenBlobs(null);
    const n = SEEN_LAYER_REFS + 40_000; // past one full layer
    for (let i = 0; i < n; i++) seen.add(ref('in:' + i));
    expect(seen.layerCount).toBe(2);
    expect(seen.size).toBeGreaterThan(n - 50); // a blob already matching is not added again
    let missed = 0;
    for (let i = 0; i < n; i += 97) if (!seen.has(ref('in:' + i))) missed++;
    expect(missed).toBe(0);
    let falses = 0; const trials = 100_000;
    for (let i = 0; i < trials; i++) if (seen.has(ref('out:' + i))) falses++;
    // About one in 100,000 per layer; RED bound: a single fixed layer holding this many would be far above.
    expect(falses / trials).toBeLessThan(1e-4);
  }, 60_000);

  it('RED: one fixed layer overfilled answers falsely far more often (the bound above can fail)', () => {
    // The same bits stretched over 4x a layer's blobs: the rate the layering exists to avoid.
    const seen = new SeenBlobs(null) as unknown as { layers: Array<{ bits: Buffer; count: number; dirty: boolean }>; add(r: string): void; has(r: string): boolean };
    // Never full: every blob goes into the one layer.
    for (let i = 0; i < SEEN_LAYER_REFS * 4; i++) { seen.add(ref('in:' + i)); seen.layers[0].count = 0; }
    let falses = 0; const trials = 20_000;
    for (let i = 0; i < trials; i++) if (seen.has(ref('out:' + i))) falses++;
    expect(falses / trials).toBeGreaterThan(1e-2);
  }, 120_000);

  it('survives a restart from its files; a layer file cut short is not trusted', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-seen-'));
    const a = new SeenBlobs(dir);
    a.add(ref('x')); a.add(ref('y'));
    expect(a.dirty).toBe(true);
    a.save();
    expect(a.dirty).toBe(false);
    const b = new SeenBlobs(dir);
    expect([b.has(ref('x')), b.has(ref('y')), b.has(ref('z'))]).toEqual([true, true, false]);
    fs.truncateSync(path.join(dir, 'agent-host-seen.0.bin'), 100);
    const c = new SeenBlobs(dir);
    expect(c.has(ref('x'))).toBe(false);
    // Read as empty, it is whole again from there on: what is added is kept.
    c.add(ref('w'));
    expect(c.has(ref('w'))).toBe(true);
  });
});
