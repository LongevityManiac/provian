/**
 * running-programs — which programs are running on this machine right now, for the session-file
 * lanes' liveness rule: a session-file turn mints only while a process of the program that owns the
 * store is running (never the daemon itself).
 *
 * One read of the OS process table, structure only: each process's id, short name, executable path
 * and command-line words. Nothing here is stored or sent. The lanes read it at most once per pass and
 * only when a store holds new bytes.
 *
 * - Linux: `/proc` (the process lane's own reader).
 * - macOS: `ps -A -o pid=,comm=` (the executable path, spaces and all) plus `ps -A -o pid=,args=` (the
 *   words of each command line, for a runtime's script operand).
 * - Windows: `tasklist /fo csv /nh` (image names only).
 * A table that cannot be read is `null`: the lanes then mint nothing (unknown = block).
 */
import path from 'path';
import { execFileSync } from 'child_process';
import { defaultSnapshotReader } from './plugins/process-lane/snapshot';
import { launcherNames } from './plugins/process-lane/ProcessLanePlugin';

/** One running process, as much of it as the OS shows. */
export interface RunningProcess {
  readonly pid: number;
  /** The short name the OS gives the process. */
  readonly comm?: string;
  /** The executable's path. */
  readonly exe?: string;
  /** The command line's words (argv[0] first). */
  readonly argv: readonly string[];
}

/** The machine's processes, or null when the process table cannot be read. */
export type ProcessLister = () => readonly RunningProcess[] | null;

const EXEC_OPTS = { encoding: 'utf8' as const, timeout: 4_000, maxBuffer: 1 << 26, windowsHide: true, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } };

/** `ps -A -o pid=,<col>=` → pid → the rest of the line. */
export function parsePsColumn(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), m[2]);
  }
  return out;
}

/** `tasklist /fo csv /nh` → one process per row (image name and pid). */
export function parseTasklistCsv(text: string): RunningProcess[] {
  const out: RunningProcess[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^"([^"]*)","(\d+)"/.exec(line.trim());
    if (m) out.push({ pid: Number(m[2]), comm: m[1], exe: m[1], argv: [m[1]] });
  }
  return out;
}

/** One table read shared by every lane in the daemon within this long. */
const SHARED_READ_MS = 1_000;
const sharedReads = new Map<NodeJS.Platform, { at: number; procs: readonly RunningProcess[] | null }>();

/** The real OS reader for this platform. Lanes polling at the same moment share one read. */
export function defaultProcessLister(platform: NodeJS.Platform = process.platform): ProcessLister {
  const read = osProcessLister(platform);
  return () => {
    const now = Date.now();
    const last = sharedReads.get(platform);
    if (last && last.procs !== null && now - last.at >= 0 && now - last.at < SHARED_READ_MS) return last.procs;
    const procs = read();
    sharedReads.set(platform, { at: now, procs });
    return procs;
  };
}

function osProcessLister(platform: NodeJS.Platform): ProcessLister {
  const self = process.pid;
  if (platform === 'linux') {
    const reader = defaultSnapshotReader('linux');
    return () => {
      try {
        const procs = [...reader.read().procs.values()].filter(p => p.pid !== self);
        // A /proc that lists nothing is not a machine with no processes: it cannot be read.
        return procs.length ? procs.map(p => ({ pid: p.pid, ...(p.comm ? { comm: p.comm } : {}), ...(p.exe ? { exe: p.exe } : {}), argv: p.argv })) : null;
      } catch { return null; }
    };
  }
  if (platform === 'darwin') {
    return () => {
      try {
        const comm = parsePsColumn(execFileSync('/bin/ps', ['-A', '-o', 'pid=,comm='], EXEC_OPTS));
        const args = parsePsColumn(execFileSync('/bin/ps', ['-A', '-o', 'pid=,args='], EXEC_OPTS));
        const out: RunningProcess[] = [];
        for (const [pid, exe] of comm) {
          if (pid === self) continue;
          out.push({ pid, comm: path.basename(exe), exe, argv: (args.get(pid) ?? '').split(/\s+/).filter(Boolean) });
        }
        return out.length ? out : null;
      } catch { return null; }
    };
  }
  if (platform === 'win32') {
    return () => {
      try {
        const out = parseTasklistCsv(execFileSync('tasklist', ['/fo', 'csv', '/nh'], EXEC_OPTS)).filter(p => p.pid !== self);
        return out.length ? out : null;
      } catch { return null; }
    };
  }
  return () => null;
}

/** The names a process goes by, as the process lane derives a launcher's (generic runtimes left out). */
export function processNameTokens(p: RunningProcess): string[] {
  return launcherNames({ ...(p.comm ? { comm: p.comm } : {}), ...(p.exe ? { exe: p.exe } : {}), argv: p.argv });
}

const norm = (n: string): string => n.toLowerCase().replace(/^\./, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

/** A process name token names `program` when it is the program's name, or begins with it followed by
 *  a separator (`openclaw-gateway` is OpenClaw's, `claude-code` is Claude's). */
export function tokenNamesProgram(token: string, program: string): boolean {
  const p = norm(program);
  if (!p) return false;
  return token === p || token.startsWith(p + '-') || token.startsWith(p + '_') || token.startsWith(p + '.');
}

/** For each program name, whether a process (other than the daemon) of it is running: each process's names are derived once. */
export function runningNames(names: Iterable<string>, procs: readonly RunningProcess[]): Map<string, boolean> {
  const tokens = new Set<string>();
  for (const p of procs) if (p.pid !== process.pid) for (const t of processNameTokens(p)) tokens.add(t);
  const out = new Map<string, boolean>();
  for (const n of names) { let up = false; for (const t of tokens) if (tokenNamesProgram(t, n)) { up = true; break; } out.set(n, up); }
  return out;
}

/** True when a process (other than the daemon) of any of these program names is running. */
export function programRunning(names: readonly string[], procs: readonly RunningProcess[], also?: (p: RunningProcess) => boolean): boolean {
  const wanted = names.map(norm).filter(Boolean);
  for (const p of procs) {
    if (p.pid === process.pid) continue;
    if (also?.(p)) return true;
    if (!wanted.length) continue;
    if (processNameTokens(p).some(t => wanted.some(w => tokenNamesProgram(t, w)))) return true;
  }
  return false;
}

/**
 * The liveness rule's time constants, shared by both session-file lanes.
 *
 * LIVE_CLOCK_SKEW_MS: a record's own time may sit this far after the moment it was read, and this far
 * before the birth of the file it was first seen in (a program stamps a record a moment before it
 * writes it; measured on real Claude Code and Codex stores, a new file's first tool-calling record is
 * written 1 s or more after the file is born).
 *
 * LIVE_WRITE_LAG_MS: how long before the store's last observed change a newly appended record's own
 * time may be. A record's own time is often when the program began the work, and the program writes
 * it when the work completes, sometimes after writing other records: Claude Code was measured writing
 * a tool-calling response up to 195 s after a later-stamped record it wrote first. Ten minutes keeps
 * every such live response, while a record carried over from older history (days or weeks old) can
 * never pass.
 */
export const LIVE_CLOCK_SKEW_MS = 2_000;
export const LIVE_WRITE_LAG_MS = 10 * 60_000;

/**
 * A file's birth time, or 0 when the filesystem gives none. On Linux, Node reads it through statx: a
 * filesystem that keeps no birth time gives 0, and where statx is unavailable the runtime reports the
 * change time in its place, which moves on every write; a birth time equal to the change time is
 * therefore treated as unknown (the lanes then fall back to when they last looked).
 */
export function fileBirthMs(st: { birthtimeMs?: number; ctimeMs: number }, platform: NodeJS.Platform = process.platform): number {
  const b = st.birthtimeMs;
  if (b === undefined || !Number.isFinite(b) || b <= 0) return 0;
  return platform === 'linux' && b === st.ctimeMs ? 0 : b;
}

/** Why a session-file record was read but never minted. */
export type LivenessRefusal =
  | 'no_own_time'
  | 'before_file_birth'
  | 'before_first_sight'
  | 'backdated'
  | 'postdated'
  | 'reread_after_rewrite'
  | 'no_previous_read'
  | 'no_program_name'
  | 'program_not_running'
  | 'program_not_observed';

/**
 * When the daemon saw each program running, so a record is judged by whether a process of its
 * program was running when the record was WRITTEN, not when the lane got round to reading it (a short
 * session can start and end between two reads of its store).
 *
 * Every pass a lane reads the process table once and records, for each program it watches, whether a
 * process of it was running. A run of reads that saw a program makes one sighting, which covers the time
 * from the successful read before it (that did not see the program: it may have started any moment
 * after) to the successful read after it (it may have exited any moment before): one poll period on each
 * side in steady running, and across a read that failed in between. Reads further apart than
 * SIGHTING_MERGE_GAP_MS are time the daemon was not looking, never bridged: there a sighting reaches one
 * poll period. A record passes when its own time falls inside a sighting. A record timed after the
 * latest successful read is not decided yet: it waits for the next one, so a process table that cannot
 * be read holds decisions rather than refusing them. A record timed when the daemon was looking and saw no
 * process of the program is `program_not_running`; one timed when the daemon was not looking at all
 * (stopped, or the table unreadable for longer than the gap) is `program_not_observed`. Neither mints.
 */
export interface SightingsState {
  /** Runs of successful reads no more than SIGHTING_MERGE_GAP_MS apart: [first, last]. */
  observed: Array<[number, number]>;
  /** Per program: [from, to, open], open (1) while the latest successful read still saw it. */
  seen: Record<string, Array<[number, number, number]>>;
}
export const SIGHTING_MERGE_GAP_MS = 60_000;
/** How long sightings are kept: longer than any delay between a record's write and its decision. */
export const SIGHTING_RETENTION_MS = 6 * 60 * 60 * 1000;
const SIGHTING_MAX_INTERVALS = 500;
const SIGHTING_MAX_PROGRAMS = 300;

export type SightingVerdict = 'live' | 'hold' | 'program_not_running' | 'program_not_observed';

export class ProgramSightings {
  constructor(readonly state: SightingsState, private readonly pollMs: number) {}

  static empty(): SightingsState { return { observed: [], seen: {} }; }

  /** A state read back from disk, or an empty one when it is missing or damaged. */
  static restore(raw: unknown): SightingsState {
    const nums = (x: unknown, n: number): boolean => Array.isArray(x) && x.length === n && x.every(v => typeof v === 'number' && Number.isFinite(v));
    if (!raw || typeof raw !== 'object') return ProgramSightings.empty();
    const r = raw as { observed?: unknown; seen?: unknown };
    const seen: Record<string, Array<[number, number, number]>> = {};
    if (r.seen && typeof r.seen === 'object') {
      for (const [k, v] of Object.entries(r.seen as Record<string, unknown>)) {
        if (Array.isArray(v) && v.every(x => nums(x, 3))) seen[k] = v as Array<[number, number, number]>;
      }
    }
    const observed = Array.isArray(r.observed) && r.observed.every(x => nums(x, 2)) ? r.observed as Array<[number, number]> : [];
    return { observed, seen };
  }

  /** One read of the process table at `at`: for each watched program, whether a process of it ran (null: the table could not be read). */
  record(at: number, running: ReadonlyMap<string, boolean> | null): void {
    if (running === null) return;
    const m = this.pollMs;
    const lastObserved = this.state.observed.at(-1);
    if (lastObserved && at < lastObserved[1]) return; // a clock that went back: never rewrite what was seen
    const prev = lastObserved?.[1];
    const continuous = prev !== undefined && at - prev <= SIGHTING_MERGE_GAP_MS;
    if (continuous) lastObserved![1] = at; else this.state.observed.push([at, at]);
    for (const [name, list] of Object.entries(this.state.seen)) {
      const last = list.at(-1);
      if (!last || last[2] !== 1 || running.get(name) === true) continue;
      // Not seen now: it stopped some moment since the read that last saw it.
      last[1] = continuous ? at : last[1] + m; last[2] = 0;
    }
    for (const [name, up] of running) {
      if (!up) continue;
      const list = this.state.seen[name] ??= [];
      const last = list.at(-1);
      if (last && last[2] === 1 && continuous) { last[1] = at; continue; }
      if (last && last[2] === 1) { last[1] += m; last[2] = 0; }
      // First seen now: it started some moment since the previous read.
      list.push([continuous ? prev! : at - m, at, 1]);
    }
    this.prune(at);
  }

  /** Was a process of any of these programs running when a record timed `t` was written? */
  verdict(names: readonly string[], t: number): SightingVerdict {
    if (names.some(n => this.state.seen[n]?.some(([a, b]) => t >= a && t <= b))) return 'live';
    const lastRead = this.state.observed.at(-1)?.[1];
    if (lastRead === undefined || t > lastRead) return 'hold';
    const m = this.pollMs;
    return this.state.observed.some(([a, b]) => t >= a - m && t <= b + m) ? 'program_not_running' : 'program_not_observed';
  }

  private prune(now: number): void {
    const floor = now - SIGHTING_RETENTION_MS;
    this.state.observed = this.state.observed.filter(([, b]) => b >= floor).slice(-SIGHTING_MAX_INTERVALS);
    const names = Object.entries(this.state.seen)
      .map(([k, v]) => [k, v.filter(([, b]) => b >= floor).slice(-SIGHTING_MAX_INTERVALS)] as const)
      .filter(([, v]) => v.length)
      .sort((x, y) => (y[1].at(-1)?.[1] ?? 0) - (x[1].at(-1)?.[1] ?? 0)).slice(0, SIGHTING_MAX_PROGRAMS);
    this.state.seen = Object.fromEntries(names.map(([k, v]) => [k, [...v]]));
  }
}

/** The verdict for a response from its records' own times: refused by the first refused time, held while any is undecided. */
export function sightingsVerdict(sightings: ProgramSightings, names: readonly string[], times: readonly number[]): SightingVerdict {
  let hold = false;
  for (const t of times) {
    const v = sightings.verdict(names, t);
    if (v === 'hold') hold = true;
    else if (v !== 'live') return v;
  }
  return hold ? 'hold' : 'live';
}
