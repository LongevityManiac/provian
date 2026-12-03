/**
 * process-table — the observer's one shared view of the machine's processes on macOS and Windows.
 *
 * The observer is a background program: it never shows a window and it does not keep launching other
 * programs. So instead of starting `ps`, `lsof`, `netstat` or PowerShell for every read, it starts ONE
 * long-lived reader (the helper) and asks it:
 *   - macOS: `provian-procs`, a small C program (libproc/sysctl) embedded in the SDK, written to
 *     `~/.provian/helpers/` under its own hash and run from there;
 *   - Windows: one hidden Windows PowerShell started with `-EncodedCommand`.
 * Linux needs neither: its readers use `/proc` in process.
 *
 * Readers either ask once (`read`, `owner`) or keep the table fresh (`want`: the table is re-read at
 * the cadence the most demanding reader asked for, only while some reader keeps asking, so an idle
 * observer reads nothing). Synchronous readers take the latest table (`latest`) and decide nothing
 * when it is too old (the caller's own "cannot read the table" path). A helper that will not start or
 * keeps dying is restarted with a growing backoff (one minute, doubling, at most one hour), never in a
 * loop; until it answers, readers see no table.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import type { ChildProcess } from 'child_process';
import { spawn, spawnSync } from '../quiet-child';
import { PROCS_HELPER_DARWIN_BASE64, PROCS_HELPER_DARWIN_SHA256 } from './procs-helper-darwin.generated';
import { procsHelperWin32EncodedCommand } from './procs-helper-win32';

/** One process as the helper reports it. */
export interface TableRow {
  readonly pid: number;
  readonly ppid: number | null;
  /** macOS only: the process group. */
  readonly pgid: number | null;
  /** macOS only. */
  readonly uid: number | null;
  /** The start time, whole seconds since the epoch (macOS: what `ps -o lstart` prints; Windows: the process's StartTime). */
  readonly startSec: number | null;
  /** macOS: as `ps -o comm` shows it (the command's first word, else the executable). Windows: the image name. */
  readonly comm: string;
  /** The executable's path, when the OS tells it. */
  readonly path: string | null;
  /** macOS: the command's words, as they are. Windows: empty (see `cmdline`). */
  readonly argv: readonly string[];
  /** macOS, only when they differ from `comm` / `argv`: as `LC_ALL=C ps` prints them (tab, newline,
   *  control and non-ASCII bytes escaped). */
  readonly psComm?: string;
  readonly psArgv?: readonly string[];
  /** Windows only: the whole command line, as Windows keeps it. */
  readonly cmdline: string | null;
  /** macOS, for pids a reader asked to measure: resident memory (KiB) and CPU time (ms). */
  readonly rssKb?: number;
  readonly cpuMs?: number;
}

export interface TableSnapshot {
  /** When the helper read it (the observer's clock, at the answer). */
  readonly at: number;
  readonly rows: readonly TableRow[];
}

/** One answer line, already parsed; null when the helper did not answer in time or is not running. */
export interface HelperLink {
  ask(command: string, args: readonly (string | number)[]): Promise<Record<string, unknown> | null>;
  stop(): void;
}

/** How long one answer may take. */
const ASK_TIMEOUT_MS = 10_000;
/** The first wait before a helper that died or would not start is started again; it doubles, to at most an hour. */
export const RESTART_FIRST_MS = 2_000;
const RESTART_MAX_MS = 60 * 60_000;
/** A helper that ran this long resets the backoff. */
const HEALTHY_AFTER_MS = 10 * 60_000;
/** An answer line longer than this is dropped (a process table of tens of thousands of processes fits). */
const MAX_LINE_BYTES = 64 << 20;

/** The helper process for this platform: how to start it. Null where there is none (Linux, others). */
export interface HelperLaunch { readonly file: string; readonly args: readonly string[] }

export function helperLaunch(platform: NodeJS.Platform = process.platform, home: string = os.homedir()): HelperLaunch | null {
  if (platform === 'darwin') {
    const file = materializeDarwinHelper(home);
    return file ? { file, args: [] } : null;
  }
  if (platform === 'win32') {
    const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
    return {
      file: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', procsHelperWin32EncodedCommand()],
    };
  }
  return null;
}

/**
 * Write the embedded macOS helper to `~/.provian/helpers/provian-procs-<sha12>` (once; a file whose
 * bytes do not hash to the embedded binary's hash is replaced) and return its path; null if it cannot.
 */
export function materializeDarwinHelper(home: string = os.homedir()): string | null {
  try {
    const dir = path.join(home, '.provian', 'helpers');
    const file = path.join(dir, `provian-procs-${PROCS_HELPER_DARWIN_SHA256.slice(0, 12)}`);
    const ok = (): boolean => {
      try { return createHash('sha256').update(fs.readFileSync(file)).digest('hex') === PROCS_HELPER_DARWIN_SHA256; } catch { return false; }
    };
    if (ok()) return file;
    const bytes = Buffer.from(PROCS_HELPER_DARWIN_BASE64, 'base64');
    if (createHash('sha256').update(bytes).digest('hex') !== PROCS_HELPER_DARWIN_SHA256) return null;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, bytes, { mode: 0o755 });
    fs.renameSync(tmp, file);
    return ok() ? file : null;
  } catch {
    return null;
  }
}

/** A line-protocol link to one long-lived helper, started on first use, restarted only with backoff. */
export class SpawnedHelperLink implements HelperLink {
  private child: ChildProcess | null = null;
  private startedAt = 0;
  private nextStartAt = 0;
  private backoffMs = RESTART_FIRST_MS;
  private seq = 0;
  private buffer = '';
  private readonly waiting = new Map<number, (v: Record<string, unknown> | null) => void>();
  /** How many times the helper was started (for the proof and the capture-health report). */
  starts = 0;

  constructor(
    private readonly launch: () => HelperLaunch | null,
    private readonly now: () => number = Date.now,
    private readonly spawnFn: typeof spawn = spawn,
  ) {}

  private ensure(): ChildProcess | null {
    if (this.child) return this.child;
    const t = this.now();
    if (t < this.nextStartAt) return null;
    const l = this.launch();
    if (!l) { this.failed(t); return null; }
    let child: ChildProcess;
    try {
      child = this.spawnFn(l.file, [...l.args], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      this.failed(t);
      return null;
    }
    this.starts += 1;
    this.child = child;
    this.startedAt = t;
    this.buffer = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onData(chunk));
    const gone = (): void => {
      if (this.child !== child) return;
      this.child = null;
      if (this.now() - this.startedAt >= HEALTHY_AFTER_MS) this.backoffMs = RESTART_FIRST_MS;
      this.failed(this.now());
      for (const done of this.waiting.values()) done(null);
      this.waiting.clear();
    };
    child.on('exit', gone);
    child.on('error', gone);
    child.stdin?.on('error', () => { /* the exit handler settles */ });
    // The helper never keeps the observer alive on its own.
    child.unref();
    (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
    (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    return child;
  }

  private failed(t: number): void {
    this.nextStartAt = t + this.backoffMs;
    this.backoffMs = Math.min(RESTART_MAX_MS, this.backoffMs * 2);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BYTES) { this.buffer = ''; return; }
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      let msg: unknown;
      try { msg = JSON.parse(line); } catch { continue; }
      if (!msg || typeof msg !== 'object') continue;
      const id = (msg as { id?: unknown }).id;
      const done = typeof id === 'number' ? this.waiting.get(id) : undefined;
      if (done) { this.waiting.delete(id as number); done(msg as Record<string, unknown>); }
    }
  }

  ask(command: string, args: readonly (string | number)[]): Promise<Record<string, unknown> | null> {
    const child = this.ensure();
    if (!child || !child.stdin) return Promise.resolve(null);
    const id = ++this.seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { if (this.waiting.delete(id)) resolve(null); }, ASK_TIMEOUT_MS);
      timer.unref?.();
      this.waiting.set(id, (v) => { clearTimeout(timer); resolve(v); });
      try {
        child.stdin!.write(`${command} ${id}${args.length ? ' ' + args.join(' ') : ''}\n`);
      } catch {
        this.waiting.delete(id);
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    try { child?.stdin?.end(); } catch { /* gone */ }
    try { child?.kill(); } catch { /* gone */ }
  }
}

const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * One helper answer to `P`, as rows; null when it is not a table. A delta (`allowEmpty`) may change
 * no row at all.
 */
export function parseTableAnswer(msg: Record<string, unknown> | null, platform: NodeJS.Platform, allowEmpty = false): TableRow[] | null {
  if (!msg || !Array.isArray(msg.procs)) return null;
  const rows: TableRow[] = [];
  for (const raw of msg.procs) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const pid = int(r.pid);
    if (pid === null || pid <= 0) continue;
    if (platform === 'win32') {
      const name = str(r.name) ?? '';
      rows.push({ pid, ppid: int(r.ppid), pgid: null, uid: null, startSec: int(r.start), comm: name, path: str(r.exe), argv: [], cmdline: str(r.cmd) });
    } else {
      const argv = Array.isArray(r.argv) ? r.argv.filter((w): w is string => typeof w === 'string') : [];
      const vargv = Array.isArray(r.vargv) ? r.vargv.filter((w): w is string => typeof w === 'string') : null;
      const vcomm = str(r.vcomm);
      rows.push({
        pid, ppid: int(r.ppid), pgid: int(r.pgid), uid: int(r.uid), startSec: int(r.start), comm: str(r.comm) ?? '', path: str(r.path), argv, cmdline: null,
        ...(vargv ? { psArgv: vargv } : {}),
        ...(vcomm !== null ? { psComm: vcomm } : {}),
        ...(int(r.rssKb) !== null ? { rssKb: int(r.rssKb)! } : {}),
        ...(int(r.cpuMs) !== null ? { cpuMs: int(r.cpuMs)! } : {}),
      });
    }
  }
  return rows.length || allowEmpty ? rows : null;
}

interface Want { cadenceMs: number; until: number; stat: readonly number[] }

/** The shared process table for one observer. */
export class ProcessTable {
  private snapshot: TableSnapshot | null = null;
  private rows = new Map<number, TableRow>();
  /** The helper generation the rows above are as of (0: none, ask for the whole table). */
  private gen = 0;
  private syncNextAt = 0;
  private syncBackoffMs = RESTART_FIRST_MS;
  private inFlight: Promise<TableSnapshot | null> | null = null;
  private readonly wants = new Map<string, Want>();
  private timer: NodeJS.Timeout | null = null;
  private timerMs = 0;

  constructor(
    private readonly link: HelperLink,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly now: () => number = Date.now,
  ) {}

  /** The latest table, if it was read no more than `maxAgeMs` ago. */
  latest(maxAgeMs: number): TableSnapshot | null {
    const s = this.snapshot;
    return s && this.now() - s.at <= maxAgeMs ? s : null;
  }

  /** Read the table now (a read already under way is shared). */
  read(): Promise<TableSnapshot | null> {
    if (this.inFlight) return this.inFlight;
    const stat = [...new Set([...this.wants.values()].flatMap((w) => w.stat))].slice(0, 32);
    // The helper answers with what changed since the generation held here (macOS), or the whole table.
    this.inFlight = this.link.ask('P', [this.gen, ...stat]).then((msg) => {
      const rows = this.apply(msg);
      if (rows) { this.snapshot = { at: this.now(), rows }; this.syncBackoffMs = RESTART_FIRST_MS; this.syncNextAt = 0; }
      return rows ? this.snapshot : null;
    }).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  /** Fold one answer into the table held here; null when the answer is not a table. */
  private apply(msg: Record<string, unknown> | null): TableRow[] | null {
    const changed = parseTableAnswer(msg, this.platform, true);
    if (!msg || changed === null) return null;
    const gen = int(msg.gen);
    if (gen === null || msg.full === true || this.gen === 0) {
      if (gen !== null && msg.full !== true) { this.gen = 0; return null; } // a delta without the table it changes
      this.rows = new Map(changed.map((r) => [r.pid, r]));
    } else {
      for (const r of changed) this.rows.set(r.pid, r);
      if (Array.isArray(msg.gone)) for (const g of msg.gone) if (typeof g === 'number') this.rows.delete(g);
    }
    this.gen = gen ?? 0;
    return this.rows.size ? [...this.rows.values()] : null;
  }

  /**
   * The latest table no older than `maxAgeMs`, else one read now, synchronously (macOS: the helper run
   * once for this answer). For a short-lived process that reads once (the recorded wrapper, a startup
   * check); the observer's own readers keep the table fresh and never get here.
   */
  latestOrReadSync(maxAgeMs: number): TableSnapshot | null {
    const fresh = this.latest(maxAgeMs);
    if (fresh || this.platform !== 'darwin') return fresh;
    // Never a loop: a reader that keeps finding no fresh table (the long-lived helper down) reads
    // synchronously again only after a growing wait, as the helper itself restarts.
    const t = this.now();
    if (t < this.syncNextAt) return null;
    this.syncNextAt = t + this.syncBackoffMs;
    this.syncBackoffMs = Math.min(RESTART_MAX_MS, this.syncBackoffMs * 2);
    const l = helperLaunch('darwin');
    if (!l) return null;
    try {
      const r = spawnSync(l.file, [...l.args], { input: 'P 1 0\n', encoding: 'utf8', timeout: 5_000, maxBuffer: MAX_LINE_BYTES });
      const line = typeof r.stdout === 'string' ? r.stdout.split('\n')[0] : '';
      const rows = parseTableAnswer(JSON.parse(line) as Record<string, unknown>, 'darwin');
      if (!rows) return null;
      // Kept as the latest table, apart from the long-lived helper's own (its generation is unrelated).
      this.snapshot = { at: this.now(), rows };
      return this.snapshot;
    } catch {
      return null;
    }
  }

  /** The pid owning the loopback TCP connection `client` -> `server`; null when none or unknown. */
  async owner(client: number, server: number): Promise<number | null> {
    if (!Number.isInteger(client) || !Number.isInteger(server) || client <= 0 || server <= 0 || client > 65535 || server > 65535) return null;
    const msg = await this.link.ask('O', [client, server]);
    return int(msg?.pid);
  }

  /**
   * Keep the table fresh at `cadenceMs` while this reader keeps asking (each call renews it for a
   * while); `stat` lists pids whose memory and CPU time the reader needs (macOS).
   */
  want(reader: string, cadenceMs: number, stat: readonly number[] = []): void {
    const t = this.now();
    const cadence = Math.max(250, Math.floor(cadenceMs));
    this.wants.set(reader, { cadenceMs: cadence, until: t + Math.max(30_000, 4 * cadence), stat });
    this.schedule();
    // The first want reads at once, so a reader's first look is not a whole cadence away.
    if (!this.snapshot || t - this.snapshot.at > cadence) void this.read();
  }

  private schedule(): void {
    const t = this.now();
    for (const [k, w] of this.wants) if (w.until < t) this.wants.delete(k);
    const ms = this.wants.size ? Math.min(...[...this.wants.values()].map((w) => w.cadenceMs)) : 0;
    if (ms === this.timerMs) return;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.timerMs = ms;
    if (ms > 0) {
      this.timer = setInterval(() => {
        this.schedule();
        if (this.wants.size) void this.read();
      }, ms);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.timerMs = 0;
    this.wants.clear();
    this.link.stop();
  }
}

let shared: ProcessTable | null = null;

/** The observer's one process table (macOS and Windows); null on platforms that read `/proc` instead. */
export function sharedProcessTable(platform: NodeJS.Platform = process.platform): ProcessTable | null {
  if (platform !== 'darwin' && platform !== 'win32') return null;
  if (!shared) shared = new ProcessTable(new SpawnedHelperLink(() => helperLaunch(platform)), platform);
  return shared;
}

/** Stop the shared table and its helper (the observer is shutting down). */
export function stopSharedProcessTable(): void {
  shared?.stop();
  shared = null;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * A start time as `LC_ALL=C ps -o lstart=` prints it on this machine, with runs of spaces made one
 * ("Wed Dec 2 09:10:37 2026"): the process lane's start keys stay what they were under `ps`.
 */
export function psLstart(startSec: number): string {
  const d = new Date(startSec * 1000);
  const p2 = (n: number): string => String(n).padStart(2, '0');
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())} ${d.getFullYear()}`;
}

/** A macOS row's command words as `ps -o command=` would give them, split on whitespace. */
export function psWords(row: TableRow): string[] {
  return (row.psArgv ?? row.argv).join(' ').split(/\s+/).filter(Boolean);
}

/** The command's words as a UTF-8 `ps -o args=` showed them: the bytes as they are, split at spaces
 *  (paths compare with paths). */
export function rawWords(row: TableRow): string[] {
  return row.argv.join(' ').split(/\s+/).filter(Boolean);
}

/** `ps -o comm=` under `LC_ALL=C`. */
export function psComm(row: TableRow): string {
  return row.psComm ?? row.comm;
}
