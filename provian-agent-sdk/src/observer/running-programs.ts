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
 * - Windows: each process's id, image name, executable path and command line from `Win32_Process`
 *   (PowerShell's `Get-CimInstance`, or `wmic` where PowerShell cannot run), the command line split into
 *   words the way Windows programs split their own, so a runtime's script operand counts as it does on
 *   macOS and Linux (`node.exe ...\node_modules\@anthropic-ai\claude-code\cli.js` is Claude Code).
 *   `tasklist /fo csv /nh` (image names only) is the last resort.
 * A table that cannot be read is `null`: the lanes then decide nothing until it reads (unknown = block).
 */
import path from 'path';
import { execFileSync } from 'child_process';
import { defaultSnapshotReader } from './plugins/process-lane/snapshot';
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

/**
 * A Windows command line split into its words, as the C runtime splits a program's own arguments: the
 * program name runs to the next quote when quoted (no escapes in it), else to the first space; after it,
 * spaces separate words outside quotes, a quote toggles quoting, `\"` is a literal quote, 2n backslashes
 * before a quote are n backslashes and the quote toggles, and backslashes elsewhere are literal.
 */
export function windowsArgv(commandLine: string): string[] {
  const out: string[] = [];
  let i = 0;
  const s = commandLine;
  while (i < s.length && /\s/.test(s[i])) i++;
  if (i >= s.length) return out;
  let first = '';
  if (s[i] === '"') { i++; while (i < s.length && s[i] !== '"') first += s[i++]; i++; }
  else while (i < s.length && !/\s/.test(s[i])) first += s[i++];
  out.push(first);
  let word = '', inWord = false, quoted = false;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      let n = 0; while (s[i] === '\\') { n++; i++; }
      if (s[i] === '"') { word += '\\'.repeat(n >> 1); if (n & 1) { word += '"'; i++; } inWord = true; }
      else { word += '\\'.repeat(n); inWord = true; }
      continue;
    }
    if (c === '"') {
      if (quoted && s[i + 1] === '"') { word += '"'; i += 2; inWord = true; continue; }
      quoted = !quoted; inWord = true; i++; continue;
    }
    if (!quoted && /\s/.test(c)) { if (inWord) { out.push(word); word = ''; inWord = false; } i++; continue; }
    word += c; inWord = true; i++;
  }
  if (inWord) out.push(word);
  return out;
}

/** One Win32_Process row as the lanes use it: a command line Windows will not show (another user's, a
 *  protected process) leaves the image name as the only word. */
function win32Process(pid: number, name: string, exePath: string | null, commandLine: string | null): RunningProcess {
  const argv = commandLine && commandLine.trim() ? windowsArgv(commandLine) : [name];
  return { pid, comm: name, exe: exePath || name, argv: argv.length ? argv : [name] };
}

/** PowerShell's `Get-CimInstance Win32_Process | ConvertTo-Json` (one object or an array). */
export function parseWin32ProcessJson(text: string): RunningProcess[] | null {
  let raw: unknown;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; }
  const rows = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : null;
  if (!rows) return null;
  const out: RunningProcess[] = [];
  const str = (v: unknown): string | null => typeof v === 'string' ? v : null;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const pid = typeof o.ProcessId === 'number' ? o.ProcessId : Number(o.ProcessId);
    const name = str(o.Name);
    if (!Number.isInteger(pid) || pid < 0 || !name) continue;
    out.push(win32Process(pid, name, str(o.ExecutablePath), str(o.CommandLine)));
  }
  return out;
}

/** `wmic process get ProcessId,Name,ExecutablePath,CommandLine /format:list`: `Key=value` lines, a blank
 *  line between processes (a command line never spans lines). */
export function parseWmicList(text: string): RunningProcess[] {
  const out: RunningProcess[] = [];
  let row: Record<string, string> = {};
  const flush = () => {
    const pid = Number(row.ProcessId);
    if (row.ProcessId !== undefined && Number.isInteger(pid) && pid >= 0 && row.Name) out.push(win32Process(pid, row.Name, row.ExecutablePath ?? null, row.CommandLine ?? null));
    row = {};
  };
  for (const line of text.split(/\r*\n/)) {
    const m = /^(CommandLine|ExecutablePath|Name|ProcessId)=(.*)$/.exec(line);
    if (m) { if (m[1] in row) flush(); row[m[1]] = m[2]; } else if (!line.trim()) flush();
  }
  flush();
  return out;
}

/** Runs one Windows command and returns its output (throws when it cannot run or fails). */
export type WindowsRunner = (file: string, args: readonly string[]) => string;

const WIN32_PROCESS_PS = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance -ClassName Win32_Process | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress';

/** The Windows process table: Win32_Process through PowerShell, else wmic, else tasklist's image names; null when none reads. */
export function windowsProcessLister(run: WindowsRunner, self: number = process.pid): ProcessLister {
  const attempts: Array<() => RunningProcess[] | null> = [
    () => parseWin32ProcessJson(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN32_PROCESS_PS])),
    () => parseWmicList(run('wmic', ['process', 'get', 'ProcessId,Name,ExecutablePath,CommandLine', '/format:list'])),
    () => parseTasklistCsv(run('tasklist', ['/fo', 'csv', '/nh'])),
  ];
  return () => {
    for (const attempt of attempts) {
      let procs: RunningProcess[] | null = null;
      try { procs = attempt(); } catch { procs = null; }
      const out = procs?.filter(p => p.pid !== self) ?? [];
      if (out.length) return out;
    }
    return null;
  };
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
    return windowsProcessLister((file, args) => execFileSync(file, [...args], { ...EXEC_OPTS, timeout: 15_000 }), self);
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
  const hasScripts = !!program.scriptPaths?.length;
  const identity = { processNames: hasScripts ? program.processNames : program.processNames.filter(n => !genericProgramName(n)), scriptPaths: program.scriptPaths };
  const live = procs.filter(e => e.pid !== process.pid);
  if (identity.processNames.length && live.some(e => processIsProgram(identity, { pid: e.pid, args: e.argv.join(' '), argv: e.argv, ...(e.exe ? { exe: e.exe } : {}) }))) return true;
  if (hasScripts) return false;
  const specific = [program.program, ...program.processNames].filter(n => !genericProgramName(n));
  return specific.length > 0 && [...runningNames(specific, live).values()].some(Boolean);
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

  /** One read of the process table at `at`: for each watched program, whether a process of it ran (null: the table could not be read). */
  record(at: number, running: ReadonlyMap<string, boolean> | null): void {
    if (running === null) return;
    const m = this.pollMs;
    const lastObserved = this.state.observed.at(-1);
    if (lastObserved && at < lastObserved[1]) return; // a clock that went back: never rewrite what was seen
    const prev = lastObserved?.[1];
    const continuous = prev !== undefined && at - prev <= SIGHTING_MERGE_GAP_MS;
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
