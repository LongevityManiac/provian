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
 * - macOS and Windows: the observer's one shared process table (process-table.ts), read by one
 *   long-lived helper, never by starting `ps` or PowerShell per read. macOS rows read as `ps -o comm=`
 *   and `ps -o args=` gave them; on Windows each process's id, image name, executable path and command
 *   line (from `Win32_Process`), the command line split into words the way Windows programs split their
 *   own, so a runtime's script operand counts as it does on macOS and Linux
 *   (`node.exe ...\node_modules\@anthropic-ai\claude-code\cli.js` is Claude Code).
 * A table that cannot be read is `null`: the lanes then decide nothing until it reads (unknown = block).
 */
import path from 'path';
import { sharedProcessTable, rawWords, type TableSnapshot } from './process-table';
import { defaultSnapshotReader, processStartedAtMs } from './plugins/process-lane/snapshot';
import { launcherNames } from './plugins/process-lane/ProcessLanePlugin';
import { processIsProgram, type ProgramWitness } from './program-witness';

/** One running process, as much of it as the OS shows. */
export interface RunningProcess {
  readonly pid: number;
  /** The short name the OS gives the process. */
  readonly comm?: string;
  /** The executable's path. */
  readonly exe?: string;
  /** The command line's words (argv[0] first). */
  readonly argv: readonly string[];
  /** Exact argument boundaries where a compatibility view splits on spaces. */
  readonly exactArgv?: readonly string[];
  /** When the OS says this process started, ms since the epoch (absent when the OS does not say). */
  readonly startMs?: number;
  /** The executable's real path as the OS reports it (Linux `/proc/<pid>/exe`, macOS proc_pidpath,
   *  Windows ExecutablePath) — never a name the process gave itself. Absent when the OS does not say. */
  readonly realExe?: string;
  /** macOS only, from the native process reader after checking the live code signature. */
  readonly codexIdentity?: 'codex' | 'com.openai.codex';
  readonly claudeIdentity?: 'com.anthropic.claude-code';
}

/** The machine's processes, or null when the process table cannot be read. */
export type ProcessLister = () => readonly RunningProcess[] | null;

export { windowsArgv } from './windows-argv';
import { windowsArgv } from './windows-argv';

/** One Win32_Process row as the lanes use it: a command line Windows will not show (another user's, a
 *  protected process) leaves the image name as the only word. */
export function win32Process(pid: number, name: string, exePath: string | null, commandLine: string | null, startSec: number | null = null): RunningProcess {
  const argv = commandLine && commandLine.trim() ? windowsArgv(commandLine) : [name];
  return { pid, comm: name, exe: exePath || name, argv: argv.length ? argv : [name], ...(startSec !== null ? { startMs: startSec * 1000 } : {}), ...(exePath ? { realExe: exePath } : {}) };
}

/** How often the shared table is read while a session-file lane is looking, and how old a read it accepts. */
export const LIVENESS_READ_MS = 2_000;
export const LIVENESS_FRESH_MS = 4_000;
const tableReadAt = new WeakMap<object, number>();

/** When a list this module returned was read from the OS (null: just now, at the call). */
export function processListReadAt(procs: readonly RunningProcess[] | null): number | null {
  return procs ? tableReadAt.get(procs) ?? null : null;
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
        return procs.length ? procs.map(p => {
          const startMs = processStartedAtMs(p.startKey, 'linux');
          return { pid: p.pid, ...(p.comm ? { comm: p.comm } : {}), ...(p.exe ? { exe: p.exe, realExe: p.exe } : {}), argv: p.argv, ...(startMs !== null ? { startMs } : {}) };
        }) : null;
      } catch { return null; }
    };
  }
  if (platform === 'darwin' || platform === 'win32') {
    // One long-lived reader for the whole observer (process-table.ts): nothing is started per read.
    const table = sharedProcessTable(platform);
    return () => {
      if (!table) return null;
      table.want('running-programs', LIVENESS_READ_MS);
      const snap = table.latest(LIVENESS_FRESH_MS);
      if (!snap) return null;
      const out = processesFromTable(snap, platform, self);
      if (!out.length) return null;
      tableReadAt.set(out, snap.at);
      return out;
    };
  }
  return () => null;
}

/** A table read → the processes the lanes see (this daemon left out). */
export function processesFromTable(snap: TableSnapshot, platform: 'darwin' | 'win32', self: number = process.pid): RunningProcess[] {
  const out: RunningProcess[] = [];
  for (const r of snap.rows) {
    if (r.pid === self) continue;
    // macOS rows read as `ps -o comm=` (the executable) and `ps -o args=` (words) gave them in a UTF-8
    // locale: the bytes as they are, so a described program's script path matches its own spelling.
    out.push(platform === 'darwin'
      ? { pid: r.pid, comm: path.basename(r.comm), exe: r.comm, argv: rawWords(r), exactArgv: r.argv, ...(r.startSec !== null ? { startMs: r.startSec * 1000 } : {}), ...(r.path ? { realExe: r.path } : {}),
          ...(r.claudeIdentity ? { claudeIdentity: r.claudeIdentity } : {}),
          ...(r.codexIdentity ? { codexIdentity: r.codexIdentity } : {}) }
      : win32Process(r.pid, r.comm, r.path, r.cmdline, r.startSec));
  }
  return out;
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

/** A name a runtime, shell or entry file goes by (`node`, `python3`, `index`): it never names a program by itself. */
export function genericProgramName(name: string): boolean {
  return launcherNames({ argv: [name] }).length === 0;
}

/**
 * Whether a process of a described program is running. By its identity, as the proxy attributes a
 * connection: an executable or argv[0] named in its processNames, with its script paths when it has
 * any; a generic runtime name (`node`) counts only together with the program's script path, never on
 * its own. A program described with script paths is known only that way. One described without them
 * is also known by a specific name: a process whose name begins with the program's own or one of its
 * non-generic processNames (`openclaw-gateway` is OpenClaw's), as the provider lane matches a store's
 * program. A generic name never matches by prefix (`node_exporter` and `node-red` are not `node`).
 */
export function describedProgramRunning(program: Pick<ProgramWitness, 'program' | 'processNames' | 'scriptPaths'>, procs: readonly RunningProcess[]): boolean {
  return describedProgramProcesses(program, procs).length > 0;
}

/** The running processes of a described program (see `describedProgramRunning`). */
export function describedProgramProcesses(program: Pick<ProgramWitness, 'program' | 'processNames' | 'scriptPaths'>, procs: readonly RunningProcess[]): RunningProcess[] {
  const hasScripts = !!program.scriptPaths?.length;
  const identity = { processNames: hasScripts ? program.processNames : program.processNames.filter(n => !genericProgramName(n)), scriptPaths: program.scriptPaths };
  const live = procs.filter(e => e.pid !== process.pid);
  const specific = hasScripts ? [] : [program.program, ...program.processNames].filter(n => !genericProgramName(n));
  return live.filter(e => (identity.processNames.length > 0 && processIsProgram(identity, { pid: e.pid, args: e.argv.join(' '), argv: e.argv, ...(e.exe ? { exe: e.exe } : {}) }))
    || (specific.length > 0 && processNameTokens(e).some(t => specific.some(n => tokenNamesProgram(t, n)))));
}

/** The earliest start time the OS gives among these processes (undefined: it gives none). */
export function earliestStart(procs: readonly RunningProcess[]): number | undefined {
  let first: number | undefined;
  for (const { startMs } of procs) if (startMs !== undefined && Number.isFinite(startMs) && (first === undefined || startMs < first)) first = startMs;
  return first;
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
  | 'program_not_observed'
  | 'not_an_ai_tool_store';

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
 * SIGHTING_MERGE_GAP_MS are time the daemon was not looking: there a sighting reaches one poll period.
 * One case is known all the same. This daemon was up on both sides of the gap (a pass ran long, the
 * machine was busy), and the OS says a process of the program running now started no later than the read
 * that last saw it: that process ran throughout, so its sighting continues. A gap the daemon was down
 * for is never bridged. A record passes when its own time falls inside a sighting. A record timed after the
 * latest successful read is not decided yet: it waits for the next one, so a process table that cannot
 * be read holds decisions rather than refusing them. A record timed when the daemon was looking for its
 * program and saw no process of it is `program_not_running`; one timed when the daemon was not looking
 * for that program (stopped, the table unreadable for longer than the gap, or the program's name not yet
 * among those it watched) is `program_not_observed`. Neither mints.
 */
export interface SightingsState {
  /** Runs of successful reads no more than SIGHTING_MERGE_GAP_MS apart: [first, last]. */
  observed: Array<[number, number]>;
  /** Per program: [from, to, open], open (1) while the latest successful read still saw it. */
  seen: Record<string, Array<[number, number, number]>>;
  /** Per program: runs of successful reads that looked for it, [first, last]. */
  watched: Record<string, Array<[number, number]>>;
}
export const SIGHTING_MERGE_GAP_MS = 60_000;
/** How long sightings are kept: longer than any delay between a record's write and its decision. */
export const SIGHTING_RETENTION_MS = 6 * 60 * 60 * 1000;
const SIGHTING_MAX_INTERVALS = 500;
const SIGHTING_MAX_PROGRAMS = 300;
/** How many program names one read may look for (every program directory under every root). */
export const SIGHTING_MAX_WATCHED = 2_000;

export type SightingVerdict = 'live' | 'hold' | 'program_not_running' | 'program_not_observed';

export class ProgramSightings {
  readonly state: SightingsState;

  constructor(state: Omit<SightingsState, 'watched'> & { watched?: SightingsState['watched'] }, private readonly pollMs: number) {
    // A state kept before names were watched individually: nothing was looked for by name yet.
    this.state = state as SightingsState;
    this.state.watched ??= {};
  }

  static empty(): SightingsState { return { observed: [], seen: {}, watched: {} }; }

  /** The latest read this daemon itself made (null: none since it started). */
  private ownRead: number | null = null;

  /** A state read back from disk, or an empty one when it is missing or damaged. */
  static restore(raw: unknown): SightingsState {
    const nums = (x: unknown, n: number): boolean => Array.isArray(x) && x.length === n && x.every(v => typeof v === 'number' && Number.isFinite(v));
    if (!raw || typeof raw !== 'object') return ProgramSightings.empty();
    const r = raw as { observed?: unknown; seen?: unknown; watched?: unknown };
    const seen: Record<string, Array<[number, number, number]>> = {};
    if (r.seen && typeof r.seen === 'object') {
      for (const [k, v] of Object.entries(r.seen as Record<string, unknown>)) {
        if (Array.isArray(v) && v.every(x => nums(x, 3))) seen[k] = v as Array<[number, number, number]>;
      }
    }
    const watched: Record<string, Array<[number, number]>> = {};
    if (r.watched && typeof r.watched === 'object') {
      for (const [k, v] of Object.entries(r.watched as Record<string, unknown>)) {
        if (Array.isArray(v) && v.every(x => nums(x, 2))) watched[k] = v as Array<[number, number]>;
      }
    }
    const observed = Array.isArray(r.observed) && r.observed.every(x => nums(x, 2)) ? r.observed as Array<[number, number]> : [];
    return { observed, seen, watched };
  }

  /**
   * One read of the process table at `at`: for each watched program, whether a process of it ran (null:
   * the table could not be read). `starts`: the earliest OS start time among a program's running
   * processes, where the OS gives one; a program first seen now is then running from that moment (never
   * earlier than the daemon was looking), not from the read before. `runningSince`: the earliest OS start
   * time among a program's running processes, used only to carry a sighting across a stall of this daemon.
   */
  record(at: number, running: ReadonlyMap<string, boolean> | null, starts?: ReadonlyMap<string, number>, runningSince: ReadonlyMap<string, number> | undefined = starts): void {
    if (running === null) return;
    const m = this.pollMs;
    const lastObserved = this.state.observed.at(-1);
    if (lastObserved && at < lastObserved[1]) return; // a clock that went back: never rewrite what was seen
    const prev = lastObserved?.[1];
    const continuous = prev !== undefined && at - prev <= SIGHTING_MERGE_GAP_MS;
    const stalled = prev !== undefined && !continuous && this.ownRead === prev;
    this.ownRead = at;
    if (continuous) lastObserved![1] = at; else this.state.observed.push([at, at]);
    let looked = 0;
    for (const name of running.keys()) {
      if (++looked > SIGHTING_MAX_WATCHED) break;
      const list = this.state.watched[name] ??= [];
      const last = list.at(-1);
      // Still looked for since the previous read: the run goes on; otherwise a new run begins here.
      if (last && continuous && last[1] === prev) last[1] = at; else list.push([at, at]);
    }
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
      const ranSince = runningSince?.get(name);
      if (last && last[2] === 1 && stalled && ranSince !== undefined && ranSince <= last[1]) { last[1] = at; continue; }
      if (last && last[2] === 1) { last[1] += m; last[2] = 0; }
      // First seen now: it started some moment since the previous read, or exactly when the OS says.
      const since = continuous ? prev! : at - m;
      const start = starts?.get(name);
      list.push([start !== undefined && Number.isFinite(start) && start <= at ? Math.max(since, start - LIVE_CLOCK_SKEW_MS) : since, at, 1]);
    }
    this.prune(at);
  }

  /**
   * When the sighting that covers `t` (a process of one of these programs running) began; null: none
   * covers it. A time after the latest read is covered by a sighting still open at that read.
   */
  coveringFrom(names: readonly string[], t: number): number | null {
    const lastRead = this.lastRead();
    let from: number | null = null;
    for (const n of names) {
      for (const [a, b, open] of this.state.seen[n] ?? []) {
        const covers = (t >= a && t <= b) || (open === 1 && lastRead !== null && t > lastRead && t >= a);
        if (covers && (from === null || a < from)) from = a;
      }
    }
    return from;
  }

  /** The latest successful read of the process table (null: none yet). */
  lastRead(): number | null { return this.state.observed.at(-1)?.[1] ?? null; }

  /** Was a process of any of these programs running when a record timed `t` was written? */
  verdict(names: readonly string[], t: number): SightingVerdict {
    if (names.some(n => this.state.seen[n]?.some(([a, b]) => t >= a && t <= b))) return 'live';
    const lastRead = this.state.observed.at(-1)?.[1];
    if (lastRead === undefined || t > lastRead) return 'hold';
    const m = this.pollMs;
    const lookedFor = names.some(n => this.state.watched[n]?.some(([a, b]) => t >= a - m && t <= b + m));
    return lookedFor ? 'program_not_running' : 'program_not_observed';
  }

  private prune(now: number): void {
    const floor = now - SIGHTING_RETENTION_MS;
    this.state.observed = this.state.observed.filter(([, b]) => b >= floor).slice(-SIGHTING_MAX_INTERVALS);
    const names = Object.entries(this.state.seen)
      .map(([k, v]) => [k, v.filter(([, b]) => b >= floor).slice(-SIGHTING_MAX_INTERVALS)] as const)
      .filter(([, v]) => v.length)
      .sort((x, y) => (y[1].at(-1)?.[1] ?? 0) - (x[1].at(-1)?.[1] ?? 0)).slice(0, SIGHTING_MAX_PROGRAMS);
    this.state.seen = Object.fromEntries(names.map(([k, v]) => [k, [...v]]));
    const watched = Object.entries(this.state.watched)
      .map(([k, v]) => [k, v.filter(([, b]) => b >= floor).slice(-SIGHTING_MAX_INTERVALS)] as const)
      .filter(([, v]) => v.length)
      .sort((x, y) => (y[1].at(-1)?.[1] ?? 0) - (x[1].at(-1)?.[1] ?? 0)).slice(0, SIGHTING_MAX_WATCHED);
    this.state.watched = Object.fromEntries(watched.map(([k, v]) => [k, [...v]]));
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
