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

/** The real OS reader for this platform. */
export function defaultProcessLister(platform: NodeJS.Platform = process.platform): ProcessLister {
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
  | 'process_table_unreadable';
