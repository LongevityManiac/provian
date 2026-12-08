/**
 * Every blob an agent host chat has named while the lane indexed it, kept for good, so a message copied
 * from one (re-appended, or into a duplicated chat, its original deleted or not) is known as a copy.
 *
 * A set that only grows, kept compact: layers of LAYER_REFS blobs each, every layer a bit set of
 * BITS_PER_REF bits per blob with HASHES bits set per blob, so each layer answers "seen" for a blob never
 * added about once in 100,000 times however many layers there are before it is full. A false answer only
 * ever passes a new message over as a copy; it never mints one. One file per layer beside the lane's
 * state, written only when that layer changed.
 */
import * as fs from 'fs';
import * as path from 'path';

export const SEEN_LAYER_REFS = 1 << 18;
const BITS_PER_REF = 24;
const LAYER_BITS = SEEN_LAYER_REFS * BITS_PER_REF;
const HASHES = 16;
/** A layer on disk: its count (4 bytes, little-endian), then its bits. */
const LAYER_BYTES = 4 + LAYER_BITS / 8;

interface Layer { bits: Buffer; count: number; dirty: boolean }

export class SeenBlobs {
  private readonly layers: Layer[] = [];

  /** `dir`: where the layer files live (`<prefix>.<n>.bin`); null keeps it in memory only. */
  constructor(private readonly dir: string | null, private readonly prefix = 'agent-host-seen') {
    if (dir === null) return;
    for (let i = 0; ; i++) {
      let b: Buffer;
      try { b = fs.readFileSync(this.file(i)); } catch { break; }
      // A layer cut short or of another size, and every one after it, is not trusted: read as empty.
      if (b.length !== LAYER_BYTES) break;
      const count = b.readUInt32LE(0);
      if (count > SEEN_LAYER_REFS) break;
      this.layers.push({ bits: b, count, dirty: false });
    }
  }

  get size(): number { return this.layers.reduce((a, l) => a + l.count, 0); }
  get layerCount(): number { return this.layers.length; }

  private file(i: number): string { return path.join(this.dir!, `${this.prefix}.${i}.bin`); }

  /** The bits a blob sets in a layer: two 32-bit slices of its name (a sha256), combined. */
  private static bitsOf(ref: string): number[] {
    const h1 = parseInt(ref.slice(0, 8), 16) >>> 0;
    const h2 = (parseInt(ref.slice(8, 16), 16) | 1) >>> 0;
    const h3 = parseInt(ref.slice(16, 24), 16) >>> 0;
    const out: number[] = [];
    for (let i = 0; i < HASHES; i++) out.push((h1 + i * h2 + ((i * i * h3) % LAYER_BITS)) % LAYER_BITS);
    return out;
  }

  private static inLayer(l: Layer, bits: readonly number[]): boolean {
    for (const i of bits) if ((l.bits[4 + (i >> 3)] & (1 << (i & 7))) === 0) return false;
    return true;
  }

  has(ref: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(ref)) return false;
    const bits = SeenBlobs.bitsOf(ref);
    return this.layers.some(l => SeenBlobs.inLayer(l, bits));
  }

  add(ref: string): void {
    if (!/^[0-9a-f]{64}$/.test(ref)) return;
    const bits = SeenBlobs.bitsOf(ref);
    if (this.layers.some(l => SeenBlobs.inLayer(l, bits))) return;
    let l = this.layers[this.layers.length - 1];
    if (!l || l.count >= SEEN_LAYER_REFS) { l = { bits: Buffer.alloc(LAYER_BYTES), count: 0, dirty: true }; this.layers.push(l); }
    for (const i of bits) l.bits[4 + (i >> 3)] |= 1 << (i & 7);
    l.count++; l.bits.writeUInt32LE(l.count, 0); l.dirty = true;
  }

  get dirty(): boolean { return this.layers.some(l => l.dirty); }

  /** Write each changed layer (atomically, readable only by this user). */
  save(): void {
    if (this.dir === null) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.layers.forEach((l, i) => {
      if (!l.dirty) return;
      const file = this.file(i); const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, l.bits, { mode: 0o600 });
      fs.renameSync(tmp, file);
      l.dirty = false;
    });
  }
}
