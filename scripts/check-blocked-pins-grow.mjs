#!/usr/bin/env node
// Refuses a change that removes or recodes a blocked-jurisdiction pin. The pin file
// (provian-backend/data/jurisdiction/blocked-ranges.json) only grows: every address pinned at
// --base must stay pinned to the same jurisdiction at --rev. Run by .githooks/pre-push.
//   node scripts/check-blocked-pins-grow.mjs --rev <sha> --base <sha>
import { execFileSync } from 'node:child_process';
import { isIP } from 'node:net';

export const PIN_FILE = 'provian-backend/data/jurisdiction/blocked-ranges.json';

export function parseAddress(text) {
  if (isIP(text) === 4) return { family: 4, value: text.split('.').reduce((a, p) => (a << 8n) | BigInt(Number(p)), 0n) };
  if (isIP(text) !== 6) throw new Error(`not an address: ${text}`);
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === null ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return { family: 6, value: groups.reduce((a, g) => (a << 16n) | BigInt(parseInt(g, 16)), 0n) };
}

const spans = file => file.ranges.map(([first, last, code]) => {
  const lo = parseAddress(first); const hi = parseAddress(last);
  return { key: `${lo.family}:${code}`, lo: lo.value, hi: hi.value, text: `${first}-${last} ${code}` };
});

/** Pins of `before` not covered by a same-jurisdiction pin of `after`. */
export function droppedPins(before, after) {
  const now = spans(after).sort((a, b) => (a.lo < b.lo ? -1 : 1));
  return spans(before).filter(old => {
    let cursor = old.lo;
    for (const s of now) {
      if (s.key !== old.key || s.hi < cursor) continue;
      if (s.lo > cursor) return true;
      cursor = s.hi + 1n;
      if (cursor > old.hi) return false;
    }
    return true;
  }).map(old => old.text);
}

function read(rev) {
  try { return JSON.parse(execFileSync('git', ['show', `${rev}:${PIN_FILE}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 })); }
  catch { return null; }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = name => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
  const rev = arg('--rev') ?? 'HEAD';
  const base = arg('--base') ?? 'origin/master';
  const before = read(base);
  if (!before) { console.log(`blocked-pins-grow: no pin file at ${base}, nothing to compare`); process.exit(0); }
  const after = read(rev) ?? { ranges: [] };
  const dropped = droppedPins(before, after);
  if (dropped.length) {
    console.error(`blocked-pins-grow: FAILED — ${dropped.length} pin(s) at ${base} are removed or recoded at ${rev}:`);
    for (const line of dropped.slice(0, 20)) console.error(`  ${line}`);
    console.error('The pin file only grows. Add ranges with provian-backend/scripts/pin-blocked-ranges.ts; never delete one.');
    process.exit(1);
  }
  console.log(`blocked-pins-grow: ok — ${before.ranges.length} pins at ${base} all kept at ${rev} (${after.ranges.length} now)`);
}
