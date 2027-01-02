/**
 * The activity ledger: what happened on this computer, as counts and times, kept for good.
 *
 * One append-only file a month under `~/.provian/recorder/activity`, one short JSON row per model
 * response, person's message, save and commit. Nothing is rewritten: what turns out different later (a response
 * that grew, a commit that was amended) is a row of its own that adds or takes away the difference. A row holds times, counts, a tool, a model, a project's
 * random ref and hashes. It never holds a prompt, code, a command, a file name, a path or a
 * conversation. It is the source of the figures an app is sent and of a receipt's `measure` lines.
 *
 * Reading streams the files. A month's times are held at once, never a longer history. Where a day
 * starts in a month's file is noted the first time the file is read, by the rows' own times, so a clock
 * that was set back hides nothing.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { ReceiptMeasures } from '../receipt-wire';
import { appendLines, dayStartMs, monthOf, nextDay, recorderDir, utcDay } from './home';
import { HandsOnTime } from './hands-on-time';
import { modelLabel } from './labels';

/** A gap between two moments of a session counts as active time up to this long. */
export const ACTIVE_GAP_MS = 5 * 60_000;
/** A model response this soon after a person's message in its session was directed by that person. */
export const DIRECTED_WINDOW_MS = 10 * 60_000;
const READ_SLICE = 1024 * 1024;
const RECENT_BYTES = 256 * 1024;
const RECENT_ROWS = 10_000;
/** How much of a file lies between two noted positions. */
const MARK_BYTES = 256 * 1024;

interface RowBase {
  /** A hash naming the event, so it is never written twice. */
  readonly id: string;
  readonly at: number;
  /** When the row was written. */
  readonly w: number;
  /** The project, when the folder had one. */
  readonly p?: string;
}
/** Something happened in a session of an AI tool: a response (`r`), a person's message (`h`), a step of a response counted elsewhere (`e`), or more tokens of a response already counted (`u`). */
export interface SessionRow extends RowBase {
  readonly k: 'r' | 'h' | 'e' | 'u';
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
  /** `u`: the response's id. */
  readonly of?: string;
}
export interface CommitRow extends RowBase {
  readonly k: 'c';
  /** -1 takes a commit back that an amended one replaced; its counts are then negative. */
  readonly n?: -1;
  readonly f: number;
  readonly a: number;
  readonly r: number;
}
export interface SaveRow extends RowBase { readonly k: 'f'; readonly p: string }
export type ActivityRow = SessionRow | CommitRow | SaveRow;
export type NewRow = Omit<SessionRow, 'w'> | Omit<CommitRow, 'w'> | Omit<SaveRow, 'w'>;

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
export function* linesFrom(file: string, from: number, required = false): Generator<{ text: string; end: number }> {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch (err) { if (required) throw err; return; }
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

/** What is remembered of a row written lately. */
interface Kept { readonly at: number; readonly p?: string; readonly i?: number; readonly o?: number }

export class ActivityLedger {
  readonly dir: string;
  /** Rows written lately, by id. A row is only ever offered twice within moments, across a restart. */
  private readonly recent = new Map<string, Kept>();
  private readonly loaded = new Set<string>();
  /** For each month's file: positions, and the latest time of any row before each. */
  private readonly marks = new Map<string, { read: number; latest: number; at: Array<{ pos: number; latest: number }> }>();
  private readonly saves = new Map<string, number>();
  private readonly messages: Array<{ s: string; at: number }> = [];

  constructor(dir: string = recorderDir(), private readonly now: () => number = Date.now) {
    this.dir = path.join(dir, 'activity');
  }

  file(month: string): string { return path.join(this.dir, `${month}.jsonl`); }

  /** A search must not mistake an unreadable ledger for an empty one. */
  *recordedIds(): Generator<string | null> {
    let files: string[];
    try { files = fs.readdirSync(this.dir); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; throw err; }
    for (const file of files) {
      if (!/^\d{4}-\d{2}\.jsonl$/.test(file)) continue;
      for (const { text } of linesFrom(path.join(this.dir, file), 0, true)) {
        const row = parseRow(text);
        yield row && row.k !== 'c' && row.k !== 'f' ? row.id : null;
      }
    }
  }

  months(): string[] {
    try { return fs.readdirSync(this.dir).map((n) => /^(\d{4}-\d{2})\.jsonl$/.exec(n)?.[1]).filter((m): m is string => !!m).sort(); } catch { return []; }
  }

  size(month: string): number { try { return fs.statSync(this.file(month)).size; } catch { return 0; } }

  /** Know the rows last written to this month's file. */
  private loadRecent(month: string): void {
    if (this.loaded.has(month)) return;
    this.loaded.add(month);
    for (const { text } of linesFrom(this.file(month), Math.max(0, this.size(month) - RECENT_BYTES))) {
      const r = parseRow(text);
      if (!r) continue;
      this.keep(r);
      if (r.k === 'h') this.messages.push({ s: r.s, at: r.at });
    }
  }

  private keep(r: NewRow): void {
    if (r.k === 'f') this.saves.set(r.p, Math.max(r.at, this.saves.get(r.p) ?? -Infinity));
    const of = r.k === 'u' && r.of ? this.recent.get(r.of) : undefined;
    if (of && r.k === 'u') this.recent.set(r.of!, { ...of, i: (of.i ?? 0) + (r.i ?? 0), o: (of.o ?? 0) + (r.o ?? 0) });
    this.recent.set(r.id, { at: r.at, ...(r.p ? { p: r.p } : {}), ...('i' in r && r.i !== undefined ? { i: r.i } : {}), ...('o' in r && r.o !== undefined ? { o: r.o } : {}) });
    while (this.recent.size > RECENT_ROWS) this.recent.delete(this.recent.keys().next().value as string);
  }

  /** What a row adds to the one already written under its id: nothing, or the tokens a response gained since. */
  private news(row: NewRow): NewRow | null {
    const had = this.recent.get(row.id);
    if (!had) return row;
    if (row.k !== 'r') return null;
    const i = Math.max(0, (row.i ?? 0) - (had.i ?? 0)), o = Math.max(0, (row.o ?? 0) - (had.o ?? 0));
    if (!i && !o) return null;
    // Under the response's own time and project, so it adds to the day and project the response is in.
    const e = row.e ?? row.at;
    return { k: 'u', id: rowId('u', row.id, (had.i ?? 0) + i, (had.o ?? 0) + o), of: row.id, at: had.at, ...(e > had.at ? { e } : {}), s: row.s, t: row.t, ...(had.p ? { p: had.p } : {}), ...(i ? { i } : {}), ...(o ? { o } : {}) };
  }

  /** The observer may have restarted during a save's thirty seconds. */
  lastSave(ref: string): number {
    this.loadRecent(monthOf(this.now() - 30_000));
    this.loadRecent(monthOf(this.now()));
    return this.saves.get(ref) ?? -Infinity;
  }

  /** The person's messages among the rows last written before this process started, by session hash. */
  recentMessages(): ReadonlyArray<{ readonly s: string; readonly at: number }> {
    this.loadRecent(monthOf(this.now()));
    return this.messages;
  }

  /** Append the rows not already written, and what a response written before has gained. Returns how many lines that was. */
  append(rows: readonly NewRow[]): number {
    // A response that began just before midnight on the last of a month may be offered again after it.
    for (const month of new Set(rows.flatMap((r) => [monthOf(r.at - 86_400_000), monthOf(r.at)]))) this.loadRecent(month);
    let written = 0, held: NewRow[] = [], heldMonth = '';
    const write = (): void => {
      if (!held.length) return;
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const now = this.now();
      appendLines(this.file(heldMonth), (last) => {
        // Never earlier than the line before it, whatever the clock was set to.
        const w = Math.max(now, parseRow(last)?.w ?? 0);
        return held.map((r) => JSON.stringify({ ...r, w }));
      });
      for (const r of held) this.keep(r);
      written += held.length; held = [];
    };
    for (const row of rows) {
      // One offered twice here is compared with the first, once that is written.
      if (held.some((h) => h.id === row.id)) write();
      const add = this.news(row);
      if (!add) continue;
      if (monthOf(add.at) !== heldMonth) { write(); heldMonth = monthOf(add.at); }
      held.push(add);
    }
    write();
    return written;
  }

  /**
   * Take back what was counted for a commit (its rows' ids, `isOne`) made at `atMs` or a little later.
   * Returns whether anything had been counted for it.
   */
  withdrawCommit(isOne: (id: string) => boolean, atMs: number): boolean {
    const rows = new Map<string, CommitRow>(), gone = new Set<string>();
    const since = atMs - 60_000;
    for (const month of this.months()) {
      if (month < monthOf(since)) continue;
      for (const { row } of this.read(month, this.positionFor(month, since))) {
        if (row?.k !== 'c') continue;
        if (row.n === -1) gone.add(row.id); else if (isOne(row.id)) rows.set(row.id, row);
      }
    }
    const back: NewRow[] = [...rows.values()].map((r) => ({ k: 'c', n: -1, id: rowId('back', r.id), at: r.at, ...(r.p ? { p: r.p } : {}), f: -r.f, a: -r.a, r: -r.r }));
    this.append(back.filter((r) => !gone.has(r.id)));
    return rows.size > 0;
  }

  /** A slow automatic writer can be recognized after its first rows were already sent.
   * Keep corrections apart from the append-only saves. Only project refs and times are needed. */
  withdrawSaves(p: string, times: number[], before: number): void {
    const byMonth = new Map<string, string[]>();
    for (let i = 0; i < times.length; i++) {
      const at = times[i], prev = i ? times[i - 1] : Number.isFinite(before) ? before : null;
      const month = monthOf(at), lines = byMonth.get(month) ?? [];
      lines.push(JSON.stringify({ p, at, prev }));
      byMonth.set(month, lines);
    }
    for (const [month, lines] of byMonth) appendLines(this.file(month) + '.withdrawn', lines);
  }

  *withdrawals(month: string, from = 0): Generator<{ p: string; at: number; prev: number | null; end: number }> {
    for (const { text, end } of linesFrom(this.file(month) + '.withdrawn', from)) {
      try {
        const { p, at, prev } = JSON.parse(text) as { p: string; at: number; prev: number | null };
        if (typeof p === 'string' && Number.isFinite(at)) yield { p, at, prev, end };
      } catch { /* incomplete line */ }
    }
  }

  /** The rows of one month's file from a position, and the position after the last whole one. */
  *read(month: string, from = 0): Generator<{ row: ActivityRow | null; end: number }> {
    for (const { text, end } of linesFrom(this.file(month), from)) yield { row: parseRow(text), end };
  }

  /** Where to start reading a month's file so that no row at or after `sinceMs` is before it. Only what the file gained since the last call is read. */
  positionFor(month: string, sinceMs: number): number {
    let m = this.marks.get(month);
    if (!m || m.read > this.size(month)) this.marks.set(month, m = { read: 0, latest: -Infinity, at: [{ pos: 0, latest: -Infinity }] });
    if (this.size(month) > m.read) for (const { row, end } of this.read(month, m.read)) {
      m.read = end;
      if (row) m.latest = Math.max(m.latest, row.at, 'e' in row ? row.e ?? 0 : 0);
      if (end - m.at[m.at.length - 1].pos >= MARK_BYTES) m.at.push({ pos: end, latest: m.latest });
    }
    let pos = 0;
    for (const x of m.at) { if (x.latest >= sinceMs) break; pos = x.pos; }
    return pos;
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
export class Tally {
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

  add(r: Omit<SessionRow, 'w'> | CommitRow): void {
    this.rows++;
    if (r.k === 'c') { this.commits += r.n ?? 1; this.files += r.f; this.added += r.a; this.removed += r.r; return; }
    this.sessions.add(r.s);
    if (r.k === 'u') { this.tokens(r); return; }
    this.tools.set(r.t, (this.tools.get(r.t) ?? 0) + 1);
    if (r.m) { const m = modelLabel(r.m); this.models.set(m, (this.models.get(m) ?? 0) + 1); }
    if (r.k === 'h') { this.messages++; this.person = true; return; }
    if (r.d === undefined) this.unknown.add(r.t); else this.person = true;
    if (r.k === 'e') return;
    this.responses++;
    if (r.d !== undefined) { this.judged++; this.directed += r.d; }
    this.tokens(r);
  }

  private tokens(r: Omit<SessionRow, 'w'>): void {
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

type HandsSpan = (project: string, a: number, b: number, ai: boolean) => void;

interface Moment { at: number; p: string | undefined }

export function activeSpans(list: Moment[], span: (p: string | undefined, a: number, b: number) => void): void {
  list.sort((a, b) => a.at - b.at);
  for (let i = 0; i + 1 < list.length; i++) span(list[i].p, list[i].at, Math.min(list[i + 1].at, list[i].at + ACTIVE_GAP_MS));
}

/** Feeds every row of [fromMs, toMs] to the tally it belongs to, and each session's active time. */
function tallyRows(ledger: ActivityLedger, fromMs: number, toMs: number, tallyFor: (project: string | undefined, ms: number) => Tally | null, spanFor: (project: string | undefined, a: number, b: number) => void, hands?: HandsSpan): void {
  const previous = new Map<string, number>();
  let carried = new Map<string, Moment[]>();
  const first = monthOf(fromMs - ACTIVE_GAP_MS), last = monthOf(toMs);
  for (const month of ledger.months()) {
    if (month < first) continue;
    // Read across midnight for the AI buffer, and until the next save closes a gap.
    if (month > last && (!hands || (!previous.size && month > monthOf(toMs + ACTIVE_GAP_MS)))) break;
    const withdrawn = new Set<string>();
    if (hands) for (const { p, at } of ledger.withdrawals(month)) withdrawn.add(rowId('f', p, at));
    const saves = new Map<string, number[]>();
    const moments = carried; carried = new Map();
    for (const { row } of ledger.read(month, ledger.positionFor(month, fromMs - ACTIVE_GAP_MS))) {
      if (!row) continue;
      if (row.k === 'f') {
        if (hands && !withdrawn.has(row.id) && row.at >= fromMs - ACTIVE_GAP_MS && (month <= last || previous.has(row.p))) {
          const times = saves.get(row.p) ?? [];
          times.push(row.at);
          saves.set(row.p, times);
        }
        continue;
      }
      if (hands && row.p && row.k !== 'c') {
        hands(row.p, row.at - ACTIVE_GAP_MS, row.at + ACTIVE_GAP_MS, true);
        if (row.e) hands(row.p, row.e - ACTIVE_GAP_MS, row.e + ACTIVE_GAP_MS, true);
      }
      if (month > last) continue;
      if (row.at >= fromMs && row.at <= toMs) tallyFor(row.p, row.at)?.add(row);
      if (row.k === 'c') continue;
      const list = moments.get(row.s) ?? [];
      list.push({ at: row.at, p: row.p });
      if (row.e !== undefined && row.e > row.at) list.push({ at: row.e, p: row.p });
      moments.set(row.s, list);
    }
    for (const [p, times] of saves) {
      let prev = previous.get(p);
      for (const at of times.sort((a, b) => a - b)) {
        if (prev !== undefined) hands!(p, prev, Math.min(at, prev + ACTIVE_GAP_MS), false);
        if (at > toMs) { previous.delete(p); break; }
        previous.set(p, prev = at);
      }
    }
    for (const [session, list] of moments) {
      activeSpans(list, spanFor);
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

export interface ReportFigures extends RecorderMeasures {
  readonly measures: ReceiptMeasures & { readonly hands_on_ms?: number };
}

/** Today's local figures. Like AI time, simultaneous hands-on stretches count once. */
export function localFigures(ledger: ActivityLedger, from: number, to: number): ReportFigures {
  const t = new Tally(from, to);
  const projects = new Map<string, HandsOnTime>();
  tallyRows(ledger, from, to, () => t, (_, a, b) => t.span(a, b), (p, a, b, ai) => {
    let h = projects.get(p);
    if (!h) projects.set(p, h = new HandsOnTime(from, to + 1));
    h.add(a, b, ai);
  });
  const figures = t.result();
  const hands_on_ms = HandsOnTime.combined(projects.values());
  return { ...figures, measures: { ...figures.measures, hands_on_ms } };
}

export interface DayActivity extends ReportFigures { readonly day: string; readonly project_ref: string }

/** Each project's figures for each of these UTC days, counting only what came at or after `sinceMs(project)`. */
export function dailyActivity(ledger: ActivityLedger, days: ReadonlySet<string>, sinceMs: ReadonlyMap<string, number>, handsSince?: number, corrected?: ReadonlySet<string>): DayActivity[] {
  const sorted = [...days].sort();
  if (!sorted.length || !sinceMs.size) return [];
  const hands = new Map<Tally, HandsOnTime>();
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
  const record: HandsSpan = (p, a, b, ai) => {
    // Every AI active span starts at a session moment and lasts at most ACTIVE_GAP_MS,
    // so the window around that moment also excludes the entire active span.
    if (handsSince === undefined || b <= handsSince || (!ai && a < Math.max(handsSince, sinceMs.get(p) ?? Infinity))) return;
    for (const day of new Set([utcDay(a), utcDay(b)])) {
      const t = tally(p, day);
      if (!t || t.toMs < handsSince) continue;
      let h = hands.get(t);
      if (!h) hands.set(t, h = new HandsOnTime(Math.max(t.fromMs, handsSince), t.toMs + 1));
      h.add(a, b, ai);
    }
  };
  tallyRows(ledger, dayStartMs(sorted[0]), dayStartMs(nextDay(sorted[sorted.length - 1])) - 1,
    (p, ms) => { const t = tally(p, utcDay(ms)); return t && ms >= t.fromMs ? t : null; },
    (p, a, b) => { tally(p, utcDay(a))?.span(a, b); if (utcDay(b) !== utcDay(a)) tally(p, utcDay(b))?.span(a, b); },
    handsSince === undefined ? undefined : record);
  // A formerly positive day may now have no rows at all. Send a replacement zero.
  if (corrected && handsSince !== undefined) for (const key of corrected) {
    const day = key.slice(0, 10);
    if (days.has(day) && dayStartMs(nextDay(day)) > handsSince) tally(key.slice(11), day);
  }
  return [...tallies].flatMap(([key, t]) => {
    const figures = t.result(), total = hands.get(t)?.total();
    if (!t.rows && !figures.measures.active_ms && total === undefined && !corrected?.has(key)) return [];
    const measures = handsSince !== undefined && t.toMs >= handsSince
      ? { ...figures.measures, hands_on_ms: total ?? 0 } : figures.measures;
    return [{ day: key.slice(0, 10), project_ref: key.slice(11), ...figures, measures }];
  })
    .sort((a, b) => a.day.localeCompare(b.day) || a.project_ref.localeCompare(b.project_ref));
}
