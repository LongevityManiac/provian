/**
 * The activity ledger: what happened on this computer, as counts and times, kept for good.
 *
 * One append-only file a month under `~/.provian/recorder/activity`, one short JSON row per model
 * response, person's message and commit. A row holds times, counts, a tool, a model, a project's
 * random ref and hashes. It never holds a prompt, code, a command, a file name, a path or a
 * conversation. It is the source of the figures an app is sent and of a receipt's `measure` lines.
 *
 * Reading streams the files. A month's times are held at once, never a longer history, and a recent
 * range is found by its position in the file without reading what came before it.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { ReceiptMeasures } from '../receipt-wire';
import { appendLines, dayStartMs, monthOf, nextDay, recorderDir, utcDay } from './home';

/** A gap between two moments of a session counts as active time up to this long. */
export const ACTIVE_GAP_MS = 5 * 60_000;
/** A model response this soon after a person's message in its session was directed by that person. */
export const DIRECTED_WINDOW_MS = 10 * 60_000;
/** Rows are written within this long of what they describe, unless the recorder was stopped meanwhile. */
const WRITE_SLACK_MS = 60 * 60_000;
const READ_SLICE = 1024 * 1024;
const RECENT_BYTES = 256 * 1024;

interface RowBase {
  /** A hash naming the event, so it is never written twice. */
  readonly id: string;
  readonly at: number;
  /** When the row was written. */
  readonly w: number;
  /** The project, when the folder had one. */
  readonly p?: string;
}
/** Something happened in a session of an AI tool: a response (`r`), a person's message (`h`), or a step of a response counted elsewhere (`e`). */
export interface SessionRow extends RowBase {
  readonly k: 'r' | 'h' | 'e';
  /** A hash of the session. */
  readonly s: string;
  readonly t: string;
  /** When it ended, when that is later than `at`. */
  readonly e?: number;
  readonly m?: string;
  readonly i?: number;
  readonly o?: number;
  /** 1: it followed a person's message closely. 0: it did not. Absent: the records do not say whether a person wrote the messages. */
  readonly d?: 0 | 1;
}
export interface CommitRow extends RowBase {
  readonly k: 'c';
  readonly f: number;
  readonly a: number;
  readonly r: number;
}
export type ActivityRow = SessionRow | CommitRow;
export type NewRow = Omit<SessionRow, 'w'> | Omit<CommitRow, 'w'>;

export function rowId(...parts: readonly (string | number)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20);
}

function parseRow(text: string): ActivityRow | null {
  try {
    const r = JSON.parse(text) as ActivityRow;
    return r && typeof r.id === 'string' && Number.isFinite(r.at) && Number.isFinite(r.w) ? r : null;
  } catch { return null; }
}

/** Every whole line from `from` to the file's end, with the position after it. */
export function* linesFrom(file: string, from: number): Generator<{ text: string; end: number }> {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  try {
    const slice = Buffer.alloc(READ_SLICE);
    let position = from, carry = Buffer.alloc(0), start = from;
    for (;;) {
      const n = fs.readSync(fd, slice, 0, slice.length, position);
      if (!n) return;
      position += n;
      carry = Buffer.concat([carry, slice.subarray(0, n)]);
      let used = 0, nl: number;
      while ((nl = carry.indexOf(10, used)) >= 0) {
        yield { text: carry.toString('utf8', used, nl), end: start + nl + 1 };
        used = nl + 1;
      }
      carry = Buffer.from(carry.subarray(used)); start += used;
    }
  } finally { fs.closeSync(fd); }
}

export class ActivityLedger {
  readonly dir: string;
  /** Ids written lately. A row is only ever offered twice within moments, across a restart. */
  private readonly recent = new Map<string, Set<string>>();
  private readonly messages: Array<{ s: string; at: number }> = [];

  constructor(dir: string = recorderDir(), private readonly now: () => number = Date.now) {
    this.dir = path.join(dir, 'activity');
  }

  file(month: string): string { return path.join(this.dir, `${month}.jsonl`); }

  months(): string[] {
    try { return fs.readdirSync(this.dir).map((n) => /^(\d{4}-\d{2})\.jsonl$/.exec(n)?.[1]).filter((m): m is string => !!m).sort(); } catch { return []; }
  }

  size(month: string): number { try { return fs.statSync(this.file(month)).size; } catch { return 0; } }

  private recentIds(month: string): Set<string> {
    let ids = this.recent.get(month);
    if (!ids) {
      ids = new Set();
      const from = Math.max(0, this.size(month) - RECENT_BYTES);
      for (const { text } of linesFrom(this.file(month), from)) {
        const r = parseRow(text);
        if (!r) continue;
        ids.add(r.id);
        if (r.k === 'h') this.messages.push({ s: r.s, at: r.at });
      }
      this.recent.set(month, ids);
    }
    return ids;
  }

  /** The person's messages among the rows last written before this process started, by session hash. */
  recentMessages(): ReadonlyArray<{ readonly s: string; readonly at: number }> {
    this.recentIds(monthOf(this.now()));
    return this.messages;
  }

  /** Append the rows not already written. Returns how many were. */
  append(rows: readonly NewRow[]): number {
    const byMonth = new Map<string, Map<string, string>>();
    let written = 0;
    for (const row of rows) {
      const month = monthOf(row.at);
      const ids = this.recentIds(month);
      const lines = byMonth.get(month) ?? new Map<string, string>();
      if (ids.has(row.id) || lines.has(row.id)) continue;
      lines.set(row.id, JSON.stringify({ ...row, w: this.now() }));
      byMonth.set(month, lines); written++;
    }
    if (written) fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const [month, lines] of byMonth) {
      appendLines(this.file(month), [...lines.values()]);
      const ids = this.recentIds(month);
      for (const id of lines.keys()) ids.add(id);
      while (ids.size > 20_000) ids.delete(ids.values().next().value as string);
    }
    return written;
  }

  /** The rows of one month's file from a position, and the position after the last whole one. */
  *read(month: string, from = 0): Generator<{ row: ActivityRow | null; end: number }> {
    for (const { text, end } of linesFrom(this.file(month), from)) yield { row: parseRow(text), end };
  }

  /**
   * Where to start reading a month for rows at or after `sinceMs`. Rows are in the order they were
   * written, and none is written before it happens, so everything earlier in the file is older.
   */
  positionFor(month: string, sinceMs: number): number {
    const target = sinceMs - WRITE_SLACK_MS;
    let lo = 0, hi = this.size(month);
    while (hi - lo > READ_SLICE / 4) {
      const mid = Math.floor((lo + hi) / 2);
      let at: { w: number; end: number } | null = null, first = true;
      for (const { row, end } of this.read(month, mid)) {
        // The first line read from the middle is usually part of one.
        if (!first && row) { at = { w: row.w, end }; break; }
        first = false;
      }
      if (at && at.w < target) lo = mid; else hi = mid;
    }
    // Back to the start of a line.
    if (lo === 0) return 0;
    for (const { end } of linesFrom(this.file(month), lo)) return end;
    return 0;
  }
}

/** What a receipt's `measure` line needs, and what an app is sent for a day. */
export interface RecorderMeasures {
  readonly measures: ReceiptMeasures;
  readonly tools: string[];
  readonly models: string[];
  /** Tools with work here where the records do not say whether a person wrote the messages. That work is left out of `person_messages` and `directed_share_bps`. */
  readonly person_unknown: string[];
  readonly from_ms: number;
  readonly to_ms: number;
}

/** Adds up rows for one project (or all) over one stretch of time. */
class Tally {
  private sessions = new Set<string>();
  private readonly tools = new Map<string, number>();
  private readonly models = new Map<string, number>();
  private readonly unknown = new Set<string>();
  private responses = 0; private directed = 0; private judged = 0; private messages = 0; private person = false;
  private input: number | null = null; private output: number | null = null;
  private commits = 0; private files = 0; private added = 0; private removed = 0;
  private spans: Array<[number, number]> = [];
  rows = 0;
  constructor(readonly fromMs: number, readonly toMs: number) {}

  add(r: ActivityRow): void {
    this.rows++;
    if (r.k === 'c') { this.commits++; this.files += r.f; this.added += r.a; this.removed += r.r; return; }
    this.sessions.add(r.s);
    this.tools.set(r.t, (this.tools.get(r.t) ?? 0) + 1);
    if (r.m) this.models.set(r.m, (this.models.get(r.m) ?? 0) + 1);
    if (r.k === 'h') { this.messages++; this.person = true; return; }
    if (r.d === undefined) this.unknown.add(r.t); else this.person = true;
    if (r.k === 'e') return;
    this.responses++;
    if (r.d !== undefined) { this.judged++; this.directed += r.d; }
    if (r.i !== undefined) this.input = (this.input ?? 0) + r.i;
    if (r.o !== undefined) this.output = (this.output ?? 0) + r.o;
  }

  /** Active from `a` to `b`, as far as it falls in this stretch. */
  span(a: number, b: number): void {
    const s = Math.max(a, this.fromMs), e = Math.min(b, this.toMs + 1);
    if (e <= s) return;
    this.spans.push([s, e]);
    if (this.spans.length > 10_000) this.merge();
  }

  /** Overlapping sessions count once. */
  private merge(): number {
    this.spans.sort((x, y) => x[0] - y[0]);
    const out: Array<[number, number]> = [];
    for (const [s, e] of this.spans) {
      const last = out[out.length - 1];
      if (last && s <= last[1]) last[1] = Math.max(last[1], e); else out.push([s, e]);
    }
    this.spans = out;
    return out.reduce((n, [s, e]) => n + (e - s), 0);
  }

  result(): RecorderMeasures {
    const most = (m: Map<string, number>): string[] => [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 20).map(([k]) => k);
    return {
      measures: {
        active_ms: Math.round(this.merge()), sessions: this.sessions.size, model_responses: this.responses,
        ...(this.input !== null ? { input_tokens: this.input } : {}), ...(this.output !== null ? { output_tokens: this.output } : {}),
        commits: this.commits, files_changed: this.files, lines_added: this.added, lines_removed: this.removed,
        ...(this.person ? { person_messages: this.messages } : {}),
        ...(this.judged ? { directed_share_bps: Math.round((this.directed * 10_000) / this.judged) } : {}),
      },
      tools: most(this.tools), models: most(this.models), person_unknown: [...this.unknown].sort(),
      from_ms: this.fromMs, to_ms: this.toMs,
    };
  }
}

interface Moment { at: number; p: string | undefined }

/** Feeds every row of [fromMs, toMs] to the tally it belongs to, and each session's active time. */
function tallyRows(ledger: ActivityLedger, fromMs: number, toMs: number, tallyFor: (project: string | undefined, ms: number) => Tally | null, spanFor: (project: string | undefined, a: number, b: number) => void): void {
  let carried = new Map<string, Moment[]>();
  const first = monthOf(fromMs - ACTIVE_GAP_MS), last = monthOf(toMs);
  for (const month of ledger.months()) {
    if (month < first || month > last) continue;
    const moments = carried; carried = new Map();
    for (const { row } of ledger.read(month, ledger.positionFor(month, fromMs))) {
      if (!row) continue;
      if (row.at >= fromMs && row.at <= toMs) tallyFor(row.p, row.at)?.add(row);
      if (row.k === 'c') continue;
      const list = moments.get(row.s) ?? [];
      list.push({ at: row.at, p: row.p });
      if (row.e !== undefined && row.e > row.at) list.push({ at: row.e, p: row.p });
      moments.set(row.s, list);
    }
    for (const [session, list] of moments) {
      list.sort((a, b) => a.at - b.at);
      for (let i = 0; i + 1 < list.length; i++) spanFor(list[i].p, list[i].at, Math.min(list[i + 1].at, list[i].at + ACTIVE_GAP_MS));
      // A session still going at the month's end carries on in the next file.
      carried.set(session, [list[list.length - 1]]);
    }
  }
}

/** The figures for one project, or for everything on this computer, over a stretch of time (both ends included). */
export function recorderMeasures(input: { projectRef?: string; fromMs: number; toMs: number }, ledger: ActivityLedger = new ActivityLedger()): RecorderMeasures {
  const t = new Tally(input.fromMs, input.toMs);
  const mine = (p: string | undefined): boolean => input.projectRef === undefined || p === input.projectRef;
  tallyRows(ledger, input.fromMs, input.toMs, (p) => (mine(p) ? t : null), (p, a, b) => { if (mine(p)) t.span(a, b); });
  return t.result();
}

export interface DayActivity extends RecorderMeasures { readonly day: string; readonly project_ref: string }

/** Each project's figures for each of these UTC days, counting only what came at or after `sinceMs(project)`. */
export function dailyActivity(ledger: ActivityLedger, days: ReadonlySet<string>, sinceMs: ReadonlyMap<string, number>): DayActivity[] {
  const sorted = [...days].sort();
  if (!sorted.length || !sinceMs.size) return [];
  const tallies = new Map<string, Tally>();
  const tally = (p: string | undefined, day: string): Tally | null => {
    const since = p === undefined ? undefined : sinceMs.get(p);
    const from = dayStartMs(day), to = dayStartMs(nextDay(day)) - 1;
    if (since === undefined || !days.has(day) || since > to) return null;
    const key = `${day} ${p}`;
    let t = tallies.get(key);
    if (!t) tallies.set(key, t = new Tally(Math.max(from, since), to));
    return t;
  };
  tallyRows(ledger, dayStartMs(sorted[0]), dayStartMs(nextDay(sorted[sorted.length - 1])) - 1,
    (p, ms) => { const t = tally(p, utcDay(ms)); return t && ms >= t.fromMs ? t : null; },
    (p, a, b) => { tally(p, utcDay(a))?.span(a, b); if (utcDay(b) !== utcDay(a)) tally(p, utcDay(b))?.span(a, b); });
  return [...tallies].filter(([, t]) => t.rows > 0 || t.result().measures.active_ms! > 0)
    .map(([key, t]) => ({ day: key.slice(0, 10), project_ref: key.slice(11), ...t.result() }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.project_ref.localeCompare(b.project_ref));
}
