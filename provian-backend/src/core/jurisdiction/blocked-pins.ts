/**
 * Pinned addresses of the blocked jurisdictions.
 *
 * The bundled DB-IP database is refreshed every month, and a monthly release can move a blocked
 * jurisdiction's addresses somewhere else (one release placed half of 175.45.176.0/22, North
 * Korea's national allocation, in Frankfurt). The pin file `data/jurisdiction/blocked-ranges.json`
 * keeps every range that any bundled release placed in a blocked jurisdiction, and the lookup
 * consults it before the database, so a later release can never move a pinned address out of the
 * blocked set. The file only grows: `scripts/pin-blocked-ranges.ts` adds what a database places in
 * a blocked jurisdiction and never removes a pin. The image build and the backend suite refuse a
 * database that places a blocked jurisdiction anywhere the file does not pin.
 */
import fs from 'fs';
import path from 'path';
import { isIP } from 'net';
import type { Reader, CityResponse } from 'maxmind';

/** Jurisdictions whose minting is blocked; the policy seed and the pins share this one list. */
export const BLOCKED_JURISDICTIONS: readonly string[] = ['KP', 'IR', 'CU', 'UA-43', 'UA-40', 'UA-14', 'UA-09'];

export const BLOCKED_PINS_PATH = path.resolve(__dirname, '../../../data/jurisdiction/blocked-ranges.json');

/** One pinned range: first and last address (inclusive) and the blocked code they resolve to. */
export type PinnedRange = readonly [first: string, last: string, code: string];
export interface PinFile { readonly ranges: readonly PinnedRange[] }

interface Span { readonly lo: bigint; readonly hi: bigint; readonly code: string }
export interface PinIndex { readonly v4: readonly Span[]; readonly v6: readonly Span[] }

/** Parses an IPv4 or IPv6 address to its family and integer value; null for anything else. */
export function parseAddress(address: string): { readonly family: 4 | 6; readonly value: bigint } | null {
  const kind = isIP(address);
  if (kind === 4) {
    return { family: 4, value: address.split('.').reduce((acc, part) => (acc << 8n) | BigInt(Number(part)), 0n) };
  }
  if (kind !== 6) return null;
  let text = address.split('%')[0];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = parseAddress(dotted[2]);
    if (!v4) return null;
    text = `${dotted[1]}${(v4.value >> 16n).toString(16)}:${(v4.value & 0xffffn).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === null ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  if (groups.length !== 8) return null;
  return { family: 6, value: groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n) };
}

export function formatAddress(family: 4 | 6, value: bigint): string {
  if (family === 4) return [24n, 16n, 8n, 0n].map(shift => ((value >> shift) & 255n).toString()).join('.');
  const groups = Array.from({ length: 8 }, (_, i) => ((value >> BigInt(112 - 16 * i)) & 0xffffn).toString(16));
  // Compress the longest run of zero groups (two or more), as RFC 5952 does.
  let best = -1; let bestLen = 1;
  for (let i = 0; i < 8;) {
    if (groups[i] !== '0') { i++; continue; }
    let j = i; while (j < 8 && groups[j] === '0') j++;
    if (j - i > bestLen) { best = i; bestLen = j - i; }
    i = j;
  }
  if (best === -1) return groups.join(':');
  return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`;
}

/**
 * The IPv4 address a v6 address stands for where the database aliases it to the IPv4 tree: the
 * IPv4-compatible and IPv4-mapped forms, 6to4 (2002::/16) and Teredo (2001::/32). The DB-IP file
 * answers those from its IPv4 data, so the pins must too.
 */
function ipv4Alias(value: bigint): bigint | null {
  if (value >> 32n === 0n || value >> 32n === 0xffffn) return value & 0xffffffffn;
  if (value >> 112n === 0x2002n) return (value >> 80n) & 0xffffffffn;
  if (value >> 96n === 0x20010000n) return (value >> 64n) & 0xffffffffn;
  return null;
}

export function buildPinIndex(file: PinFile): PinIndex {
  const v4: Span[] = []; const v6: Span[] = [];
  for (const [first, last, code] of file.ranges) {
    const lo = parseAddress(first); const hi = parseAddress(last);
    if (!lo || !hi || lo.family !== hi.family || lo.value > hi.value || !BLOCKED_JURISDICTIONS.includes(code)) {
      throw new Error(`blocked_pin_invalid: ${first}-${last} ${code}`);
    }
    (lo.family === 4 ? v4 : v6).push({ lo: lo.value, hi: hi.value, code });
  }
  for (const spans of [v4, v6]) {
    spans.sort((a, b) => (a.lo < b.lo ? -1 : a.lo > b.lo ? 1 : 0));
    for (let i = 1; i < spans.length; i++) {
      if (spans[i].lo <= spans[i - 1].hi) throw new Error(`blocked_pin_overlap: ${spans[i - 1].code}/${spans[i].code}`);
    }
  }
  return { v4, v6 };
}

function find(spans: readonly Span[], value: bigint): string | null {
  let lo = 0; let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (value < spans[mid].lo) hi = mid - 1;
    else if (value > spans[mid].hi) lo = mid + 1;
    else return spans[mid].code;
  }
  return null;
}

/** The blocked code an address is pinned to, or null when no pin covers it. */
export function pinnedCode(index: PinIndex, address: string): string | null {
  const parsed = parseAddress(address);
  if (!parsed) return null;
  if (parsed.family === 4) return find(index.v4, parsed.value);
  const alias = ipv4Alias(parsed.value);
  return alias === null ? find(index.v6, parsed.value) : find(index.v4, alias);
}

let loaded: PinIndex | null = null;
/** The bundled pin index. Throws when the file is missing or malformed; the caller fails closed. */
export function bundledPins(): PinIndex {
  loaded ??= buildPinIndex(JSON.parse(fs.readFileSync(BLOCKED_PINS_PATH, 'utf8')) as PinFile);
  return loaded;
}

/**
 * Every range a database answers with a blocked code, merged where adjacent ranges share a code.
 * Walks the search tree from the raw file; IPv6 branches that alias back to the IPv4 tree are
 * walked once, as IPv4.
 */
export function blockedRangesInDatabase(db: Buffer, reader: Reader<CityResponse>,
  classify: (record: CityResponse | null) => string | null): Array<{ family: 4 | 6; lo: bigint; hi: bigint; code: string }> {
  const { nodeCount, recordSize, nodeByteSize } = reader.metadata;
  if (![24, 28, 32].includes(recordSize)) throw new Error(`mmdb_record_size_${recordSize}`);
  const left = (node: number): number => {
    const o = node * nodeByteSize;
    return recordSize === 24 ? db.readUIntBE(o, 3) : recordSize === 28 ? ((db[o + 3] & 0xf0) << 20) | db.readUIntBE(o, 3) : db.readUInt32BE(o);
  };
  const right = (node: number): number => {
    const o = node * nodeByteSize;
    return recordSize === 24 ? db.readUIntBE(o + 3, 3) : recordSize === 28 ? ((db[o + 3] & 0x0f) << 24) | db.readUIntBE(o + 4, 3) : db.readUInt32BE(o + 4);
  };
  let ipv4Start = 0;
  if (reader.metadata.ipVersion === 6) for (let i = 0; i < 96 && ipv4Start < nodeCount; i++) ipv4Start = left(ipv4Start);
  const byRecord = new Map<number, string | null>();
  const leaves: Array<{ family: 4 | 6; lo: bigint; hi: bigint; code: string }> = [];
  const walk = (family: 4 | 6, root: number): void => {
    const bits = family === 4 ? 32 : 128;
    const stack: Array<[node: number, prefix: bigint, depth: number]> = [[root, 0n, 0]];
    while (stack.length) {
      const [node, prefix, depth] = stack.pop() as [number, bigint, number];
      if (node === nodeCount) continue;
      if (node > nodeCount) {
        let code = byRecord.get(node);
        if (code === undefined) {
          code = classify(reader.get(formatAddress(family, prefix)));
          byRecord.set(node, code);
        }
        if (code) leaves.push({ family, lo: prefix, hi: prefix + (1n << BigInt(bits - depth)) - 1n, code });
        continue;
      }
      if (depth >= bits || (family === 6 && depth > 0 && node === ipv4Start)) continue;
      stack.push([right(node), prefix | (1n << BigInt(bits - depth - 1)), depth + 1]);
      stack.push([left(node), prefix, depth + 1]);
    }
  };
  walk(4, ipv4Start);
  if (reader.metadata.ipVersion === 6) walk(6, 0);
  leaves.sort((a, b) => a.family - b.family || (a.lo < b.lo ? -1 : a.lo > b.lo ? 1 : 0));
  const merged: typeof leaves = [];
  for (const leaf of leaves) {
    const last = merged[merged.length - 1];
    if (last && last.family === leaf.family && last.code === leaf.code && last.hi + 1n === leaf.lo) last.hi = leaf.hi;
    else merged.push({ ...leaf });
  }
  return merged;
}

/** Parts of the given ranges that no pin covers (with the same code or any other). */
export function unpinned(index: PinIndex, ranges: ReadonlyArray<{ family: 4 | 6; lo: bigint; hi: bigint; code: string }>):
  Array<{ family: 4 | 6; lo: bigint; hi: bigint; code: string }> {
  const out: Array<{ family: 4 | 6; lo: bigint; hi: bigint; code: string }> = [];
  for (const range of ranges) {
    const spans = range.family === 4 ? index.v4 : index.v6;
    let cursor = range.lo;
    for (const span of spans) {
      if (span.hi < cursor) continue;
      if (span.lo > range.hi) break;
      if (span.lo > cursor) out.push({ ...range, lo: cursor, hi: span.lo - 1n });
      cursor = span.hi + 1n;
      if (cursor > range.hi) break;
    }
    if (cursor <= range.hi) out.push({ ...range, lo: cursor });
  }
  return out;
}

/** Adds the uncovered parts of `ranges` to the pins; an existing pin is never changed or removed. */
export function extendPins(file: PinFile, ranges: ReadonlyArray<{ family: 4 | 6; lo: bigint; hi: bigint; code: string }>): PinFile {
  const additions = unpinned(buildPinIndex(file), ranges);
  const all = [
    ...file.ranges.map(([first, last, code]) => {
      const lo = parseAddress(first) as { family: 4 | 6; value: bigint };
      return { family: lo.family, lo: lo.value, hi: (parseAddress(last) as { value: bigint }).value, code };
    }),
    ...additions,
  ].sort((a, b) => a.family - b.family || (a.lo < b.lo ? -1 : a.lo > b.lo ? 1 : 0));
  const merged: typeof all = [];
  for (const range of all) {
    const last = merged[merged.length - 1];
    if (last && last.family === range.family && last.code === range.code && last.hi + 1n === range.lo) last.hi = range.hi;
    else merged.push({ ...range });
  }
  return { ranges: merged.map(r => [formatAddress(r.family, r.lo), formatAddress(r.family, r.hi), r.code] as const) };
}
