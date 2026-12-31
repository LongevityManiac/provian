/**
 * Two things a Codex session file says about itself that no single record does. Both are read from the
 * file, so a restart, or recording that starts partway through a session, finds the same answer.
 */
import fs from 'fs';
import { linesFrom } from './activity-ledger';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const parse = (text: string): Obj | null => { try { const v: unknown = JSON.parse(text); return isObj(v) ? v : null; } catch { return null; } };
const BLOCK = 1024 * 1024;
/** Codex copies a history in one go. Whatever comes this long after the record before it was not copied. */
const COPY_PAUSE_MS = 1_000;

/** A `token_count`'s running total: the same total again is the same response again. */
export function runningTotal(rec: Obj): string | null {
  const p = rec.payload;
  if (rec.type !== 'event_msg' || !isObj(p) || p.type !== 'token_count' || !isObj(p.info)) return null;
  return isObj(p.info.total_token_usage) ? JSON.stringify(p.info.total_token_usage) : null;
}

/** Whole lines of a file before `end`, last first. */
function* linesBack(file: string, end: number): Generator<string> {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  try {
    let at = end, rest = Buffer.alloc(0);
    while (at > 0) {
      const from = Math.max(0, at - BLOCK), block = Buffer.alloc(at - from);
      if (fs.readSync(fd, block, 0, block.length, from) !== block.length) return;
      let buf = Buffer.concat([block, rest]), nl: number;
      while ((nl = buf.lastIndexOf(10)) >= 0) {
        if (nl + 1 < buf.length) yield buf.toString('utf8', nl + 1);
        buf = buf.subarray(0, nl);
      }
      rest = Buffer.from(buf); at = from;
    }
    if (rest.length) yield rest.toString('utf8');
  } finally { fs.closeSync(fd); }
}

/**
 * How the session wrote its usage just before `end`: with a record that names each response
 * (`byId`), which newer versions write ahead of the running total, or with the total alone. Reads back
 * only to the last response or two.
 */
export function codexUsageBefore(file: string, end: number): { byId: boolean; total: string | null } {
  let total: string | null = null;
  for (const text of linesBack(file, end)) {
    if (!text.includes('"token_')) continue;
    const rec = parse(text);
    if (!rec) continue;
    if (rec.type === 'token_usage_record') return { byId: true, total };
    const t = runningTotal(rec);
    if (t === null) continue;
    if (total !== null && t !== total) break;
    total = t;
  }
  return { byId: false, total };
}

/**
 * Where a forked session's own records begin. Codex writes the parent's history into the new file first,
 * under new times, and then the new session's settings under its own id. Versions that do not write that
 * are told by the pause after the copy. Null while the copy is all there is so far.
 */
export function codexOwnFrom(file: string, threadId: string): number | null {
  let start = 0, before: number | null = null, pause: number | null = null;
  for (const { text, end } of linesFrom(file, 0)) {
    const at = Date.parse(/"timestamp":"([^"]{1,40})"/.exec(text.slice(0, 200))?.[1] ?? '');
    if (pause === null && before !== null && at - before >= COPY_PAUSE_MS) pause = start;
    if (Number.isFinite(at)) before = at;
    if (text.includes('"thread_settings_applied"')) {
      const p = parse(text)?.payload;
      if (isObj(p) && p.type === 'thread_settings_applied' && p.thread_id === threadId) return end;
    }
    start = end;
  }
  return pause;
}
