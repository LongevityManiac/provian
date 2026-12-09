/**
 * Raw DEFLATE (RFC 1951) decompression for the app — Hermes has no zlib and no
 * DecompressionStream, and a PE sealed by an agent's machine may be compressed before it is sealed.
 * A small, dependency-free decoder of the canonical-Huffman form (stored, fixed and dynamic
 * blocks). Output is bounded by `maxBytes`: a stream that would inflate past it is refused, so a
 * compressed box can never make the app allocate more than the caller allows.
 *
 * Pure: no I/O. Throws InflateError on any malformed stream.
 */

export class InflateError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'InflateError';
    }
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MAX_BITS = 15;

/** A canonical Huffman code: how many codes of each length, and the symbols in code order. */
interface Huffman {
    readonly counts: Uint16Array;
    readonly symbols: Uint16Array;
}

function buildHuffman(lengths: Uint8Array, n: number): Huffman {
    const counts = new Uint16Array(MAX_BITS + 1);
    for (let s = 0; s < n; s++) counts[lengths[s]]++;
    counts[0] = 0;
    // Over-subscribed lengths describe no prefix code; an incomplete code is allowed (its unused
    // codes are refused when met).
    let left = 1;
    for (let len = 1; len <= MAX_BITS; len++) {
        left = left * 2 - counts[len];
        if (left < 0) throw new InflateError('inflate_code_oversubscribed');
    }
    const offsets = new Uint16Array(MAX_BITS + 2);
    for (let len = 1; len <= MAX_BITS; len++) offsets[len + 1] = offsets[len] + counts[len];
    const symbols = new Uint16Array(n);
    for (let s = 0; s < n; s++) if (lengths[s] !== 0) symbols[offsets[lengths[s]]++] = s;
    return { counts, symbols };
}

let fixedLiteral: Huffman | null = null;
let fixedDistance: Huffman | null = null;

function fixedTables(): { literal: Huffman; distance: Huffman } {
    if (fixedLiteral === null || fixedDistance === null) {
        const lengths = new Uint8Array(288);
        for (let s = 0; s < 144; s++) lengths[s] = 8;
        for (let s = 144; s < 256; s++) lengths[s] = 9;
        for (let s = 256; s < 280; s++) lengths[s] = 7;
        for (let s = 280; s < 288; s++) lengths[s] = 8;
        fixedLiteral = buildHuffman(lengths, 288);
        const dist = new Uint8Array(30).fill(5);
        fixedDistance = buildHuffman(dist, 30);
    }
    return { literal: fixedLiteral, distance: fixedDistance };
}

/** Inflate a raw DEFLATE stream (no zlib/gzip wrapper) into at most `maxBytes` bytes. */
export function inflateRaw(input: Uint8Array, maxBytes: number): Uint8Array {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new InflateError('inflate_limit_invalid');
    let pos = 0;
    let bitBuf = 0;
    let bitCount = 0;
    let out = new Uint8Array(Math.min(maxBytes, Math.max(1024, input.length * 4)));
    let outLen = 0;

    const bits = (n: number): number => {
        while (bitCount < n) {
            if (pos >= input.length) throw new InflateError('inflate_truncated');
            bitBuf |= input[pos++] << bitCount;
            bitCount += 8;
        }
        const v = bitBuf & ((1 << n) - 1);
        bitBuf >>>= n;
        bitCount -= n;
        return v;
    };

    const ensure = (extra: number): void => {
        const need = outLen + extra;
        if (need > maxBytes) throw new InflateError('inflate_too_large');
        if (need <= out.length) return;
        let size = Math.max(1, out.length * 2);
        while (size < need) size *= 2;
        const grown = new Uint8Array(Math.min(size, maxBytes));
        grown.set(out.subarray(0, outLen));
        out = grown;
    };

    const decode = (h: Huffman): number => {
        let code = 0;
        let first = 0;
        let index = 0;
        for (let len = 1; len <= MAX_BITS; len++) {
            code |= bits(1);
            const count = h.counts[len];
            if (code - first < count) return h.symbols[index + (code - first)];
            index += count;
            first = (first + count) << 1;
            code <<= 1;
        }
        throw new InflateError('inflate_code_invalid');
    };

    const codes = (literal: Huffman, distance: Huffman): void => {
        for (;;) {
            const sym = decode(literal);
            if (sym < 256) {
                ensure(1);
                out[outLen++] = sym;
                continue;
            }
            if (sym === 256) return;
            const li = sym - 257;
            if (li >= LENGTH_BASE.length) throw new InflateError('inflate_length_invalid');
            const length = LENGTH_BASE[li] + bits(LENGTH_EXTRA[li]);
            const di = decode(distance);
            if (di >= DIST_BASE.length) throw new InflateError('inflate_distance_invalid');
            const dist = DIST_BASE[di] + bits(DIST_EXTRA[di]);
            if (dist > outLen) throw new InflateError('inflate_distance_too_far');
            ensure(length);
            for (let k = 0; k < length; k++) {
                out[outLen] = out[outLen - dist];
                outLen++;
            }
        }
    };

    const stored = (): void => {
        // Drop the rest of the current byte; the reader never holds a whole unread byte.
        bitBuf = 0;
        bitCount = 0;
        if (pos + 4 > input.length) throw new InflateError('inflate_truncated');
        const len = input[pos] | (input[pos + 1] << 8);
        const nlen = input[pos + 2] | (input[pos + 3] << 8);
        pos += 4;
        if (len !== (~nlen & 0xffff)) throw new InflateError('inflate_stored_length_invalid');
        if (pos + len > input.length) throw new InflateError('inflate_truncated');
        ensure(len);
        out.set(input.subarray(pos, pos + len), outLen);
        outLen += len;
        pos += len;
    };

    const dynamic = (): void => {
        const nlen = bits(5) + 257;
        const ndist = bits(5) + 1;
        const ncode = bits(4) + 4;
        if (nlen > 286 || ndist > 30) throw new InflateError('inflate_counts_invalid');
        const lengths = new Uint8Array(320);
        for (let i = 0; i < ncode; i++) lengths[CODE_LENGTH_ORDER[i]] = bits(3);
        const lencode = buildHuffman(lengths, 19);
        const all = new Uint8Array(nlen + ndist);
        let i = 0;
        while (i < nlen + ndist) {
            const sym = decode(lencode);
            if (sym < 16) {
                all[i++] = sym;
                continue;
            }
            let value = 0;
            let repeat: number;
            if (sym === 16) {
                if (i === 0) throw new InflateError('inflate_repeat_without_length');
                value = all[i - 1];
                repeat = 3 + bits(2);
            } else if (sym === 17) {
                repeat = 3 + bits(3);
            } else {
                repeat = 11 + bits(7);
            }
            if (i + repeat > nlen + ndist) throw new InflateError('inflate_lengths_overrun');
            while (repeat-- > 0) all[i++] = value;
        }
        if (all[256] === 0) throw new InflateError('inflate_no_end_code');
        const literal = buildHuffman(all.subarray(0, nlen), nlen);
        const distance = buildHuffman(all.subarray(nlen), ndist);
        codes(literal, distance);
    };

    let last = 0;
    do {
        last = bits(1);
        const type = bits(2);
        if (type === 0) stored();
        else if (type === 1) {
            const t = fixedTables();
            codes(t.literal, t.distance);
        } else if (type === 2) dynamic();
        else throw new InflateError('inflate_block_type_invalid');
    } while (last === 0);
    return out.slice(0, outLen);
}
