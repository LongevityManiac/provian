/** A search has its own scratch file. It cannot append to the activity ledger.
 * Only completed files survive a restart. A partial file is read again from its header. */
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { atomicReplacePrivateFile } from '../durable-private-file';
import { activeSpans, ActivityLedger, linesFrom, rowId, Tally, type DayActivity, type SessionRow } from './activity-ledger';
import { dayStartMs, utcDay } from './home';
import { ProjectStore } from './projects';
import { SessionActivity } from './session-activity';
import { readStore, sessionStores } from './find-sessions';

const DAY = 86_400_000;
type Row = Omit<SessionRow, 'w' | 'i' | 'o'> & { p: string; i?: number; o?: number };
export type FoundDay = Omit<DayActivity, 'measures'> & {
  measures: Pick<DayActivity['measures'], 'active_ms' | 'sessions' | 'model_responses' | 'input_tokens' | 'output_tokens'>;
};
export interface Search {
  key: string;
  since_ms: number;
  at: number;
  project_bytes: number;
}
export interface Progress {
  files: number;
  unreadable: number;
}
export function newSearch(projects: ProjectStore, at: number, since: number): Search {
  return { key: randomBytes(16).toString('hex'), since_ms: Math.max(at - 365 * DAY, since), at, project_bytes: projects.snapshotSize() };
}
export const scratch = (dir: string, job: Search): string => path.join(dir, 'find-' + job.key);
export function progress(dir: string, job: Search): Progress {
  try { return JSON.parse(fs.readFileSync(path.join(scratch(dir, job), 'progress'), 'utf8')) as Progress; }
  catch { return { files: 0, unreadable: 0 }; }
}

/** Same sessions, five-minute gaps, overlapping spans and token counts as the recorded figures.
 * Explicit allowlist at the wire boundary. No fields about people, saves or commits. */
function* figures(rows: Iterable<Row>, since: number, before: Map<string, number>): Generator<void, FoundDay[]> {
  const days = new Map<string, Tally>();
  const sessions = new Map<string, { at: number; p: string }[]>();
  const tally = (p: string, at: number): Tally => {
    const day = utcDay(at), key = day + ' ' + p;
    let t = days.get(key);
    if (!t) {
      const start = dayStartMs(day);
      days.set(key, t = new Tally(Math.max(start, since), Math.min(start + DAY, before.get(p)!) - 1));
    }
    return t;
  };
  for (const r of rows) {
    yield;
    tally(r.p, r.at).add(r);
    const times = sessions.get(r.s) ?? [];
    times.push({ at: r.at, p: r.p });
    if (r.e && r.e > r.at) times.push({ at: r.e, p: r.p });
    sessions.set(r.s, times);
  }
  for (const times of sessions.values()) {
    yield;
    activeSpans(times, (p, a, b) => {
      if (!p) return;
      tally(p, a).span(a, b);
      if (utcDay(a) !== utcDay(b)) tally(p, b).span(a, b);
    });
  }
  const list: FoundDay[] = [];
  for (const [key, t] of days) {
    yield;
    const { measures, ...day } = t.result();
    const { active_ms, sessions, model_responses, input_tokens, output_tokens } = measures;
    if (!t.rows && !active_ms) continue;
    list.push({ day: key.slice(0, 10), project_ref: key.slice(11), ...day, person_unknown: day.tools,
      measures: { active_ms, sessions, model_responses, input_tokens, output_tokens } });
  }
  return list.sort((a, b) => a.day.localeCompare(b.day) || a.project_ref.localeCompare(b.project_ref));
}

function* scan(dir: string, app: string, job: Search): Generator<boolean, FoundDay[]> {
  const root = scratch(dir, job), journal = path.join(root, 'rows'), status = path.join(root, 'progress');
  const recorder = path.dirname(path.dirname(dir));
  const home = path.dirname(path.dirname(recorder));
  const projects = new ProjectStore(recorder, Date.now, job.project_bytes);
  const match = projects.history(app);
  const shared = projects.list().filter(p => p.apps[app] !== undefined && p.folders.length);
  if (!shared.length) return [];
  const before = new Map(shared.map(p => [p.ref, Math.min(job.at, ...Object.values(p.apps), ...p.folders.map(f => f.since_ms))]));
  const recorded = new Set<string>();
  const ledger = new ActivityLedger(recorder);
  for (const id of ledger.recordedIds()) {
    yield false;
    if (id) recorded.add(id);
  }

  const done = new Set<string>(), rows = new Map<string, Row>();
  const keep = (row: Row): void => {
    if (recorded.has(row.id) || !before.has(row.p)) return;
    const had = rows.get(row.id);
    if (!had) rows.set(row.id, row);
    else if (row.k === 'r' && had.p === row.p) {
      if (row.i !== undefined) had.i = Math.max(row.i, had.i ?? 0);
      if (row.o !== undefined) had.o = Math.max(row.o, had.o ?? 0);
    }
  };
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const state = progress(dir, job);
  // Finish reading and repairing a previous run before opening for append.
  // Windows append handles cannot truncate, and a non-append writer would
  // start at byte zero, overwriting completed files on resume.
  if (fs.existsSync(journal)) {
    let end = 0;
    for (const line of linesFrom(journal, 0, true)) {
      yield false;
      if (/^"[a-f0-9]{20}"$/.test(line.text)) end = line.end;
    }
    if (fs.statSync(journal).size !== end) fs.truncateSync(journal, end);
    for (const line of linesFrom(journal, 0, true)) {
      yield false;
      const value = JSON.parse(line.text) as Row | string;
      if (typeof value === 'string') done.add(value);
      else keep(value);
    }
    state.files = done.size;
  }
  const fd = fs.openSync(journal, 'a', 0o600);
  try {
    const checkpoint = (): void => {
      fs.fsyncSync(fd);
      atomicReplacePrivateFile(status, JSON.stringify(state));
    };
    const unreadable = (): void => { state.unreadable++; };
    let writing = false;
    const places = new Map<string, { ref: string; before: number }>();
    const activity = new SessionActivity({
      enabled: () => true, now: () => job.at,
      projects: { match(folder) {
        const place = match(folder);
        if (!place) return null;
        const key = place.ref + ':' + place.before;
        places.set(key, place);
        return key;
      } },
      ledger: {
        dir: root, recentMessages: () => [],
        append(batch) {
          const lines: string[] = [];
          for (const r of batch) {
            if (r.k === 'c' || r.k === 'f' || !r.p || r.at < job.since_ms || recorded.has(r.id)) continue;
            const place = places.get(r.p);
            if (!place || r.at >= place.before || r.at >= before.get(place.ref)! || (r.e ?? r.at) >= Math.min(place.before, before.get(place.ref)!)) continue;
            const row = { ...r, p: place.ref };
            keep(row);
            lines.push(JSON.stringify(row));
          }
          if (lines.length) {
            writing = true;
            fs.writeFileSync(fd, lines.join('\n') + '\n');
            writing = false;
          }
          return lines.length;
        },
      },
    });
    for (const store of sessionStores(home, unreadable)) {
      yield false;
      if (!store) continue;
      const key = rowId(store.file);
      if (done.has(key)) continue;
      try {
        for (const _ of readStore(store, activity, job.since_ms, job.at)) yield false;
      } catch (err) {
        if (writing) throw err;
        unreadable();
      }
      fs.writeFileSync(fd, JSON.stringify(key) + '\n');
      done.add(key);
      if (++state.files % 32 === 0 || state.files === 1) checkpoint();
      yield true;
    }
    checkpoint();
  } finally { fs.closeSync(fd); }
  const result = figures(rows.values(), job.since_ms, before);
  for (;;) {
    const next = result.next();
    if (next.done) return next.value;
    yield false;
  }
}

/** Give a slice about 2 ms of work, then pay for all the CPU it used before reading more.
 * A pause even for a tiny file. No busy waits, subprocesses or timers left while idle. */
export async function search(dir: string, app: string, job: Search, current: () => boolean): Promise<FoundDay[] | null> {
  const steps = scan(dir, app, job);
  try {
    for (;;) {
      const cpu = process.cpuUsage(), start = performance.now();
      if (!current()) return null;
      do {
        const step = steps.next();
        if (step.done) return step.value;
        if (step.value) break;
      } while (performance.now() - start < 2);
      const used = process.cpuUsage(cpu);
      await new Promise(resolve => setTimeout(resolve, Math.max(30, Math.ceil((used.user + used.system) * 0.032))));
    }
  } finally { steps.return([]); }
}
