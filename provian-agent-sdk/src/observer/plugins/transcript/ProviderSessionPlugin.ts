/**
 * The provider-format session lane: tool-calling model responses found in ANY session store on this
 * machine by the AI providers' own formats — no program description, catalog or setup step.
 *
 * Where it looks: line-delimited JSON files (`.jsonl`) under the home directory's dot-directories and
 * the platform's application-data directories, a bounded walk that skips caches, package trees and
 * this machine's own Provian state. A file becomes a session store only by holding a record the
 * provider-format reader (`provider-formats.ts`) recognizes; every other line is ignored. A store a
 * program already DESCRIBED for the transcript lane is left to that lane, and so is the store of a
 * program set up on the OTel or proxy lane: one program, one lane. An agent whose lane was set up as
 * the process lane (a recorded template launcher, on a platform that lane reads, with no program on
 * another lane) keeps it: there this lane stands down (`processLaneOwnsMachine`).
 *
 * What it mints: one `agent_tool_orchestration` PE per model response that calls a tool — the lane
 * groups a response a store saved block by block (one response id) or item by item (consecutive
 * output items), and emits it when the next response starts or the file has been quiet for
 * RESPONSE_SETTLE_MS. The PE carries the transcript lane's marker (`source: transcript`), the
 * recognized format, the tool count and names, privacy-hashed origins, and `model_usage` (model id
 * and token counts when the store saved them; never estimated).
 *
 * Once: every response is claimed in the machine's turn ledger under its response id and tool-call
 * ids before it is emitted, so a response the model proxy (or an earlier read of a rewritten file)
 * already witnessed is never emitted again; its relay turn id is the cross-lane call-id anchor.
 * Only records written after this lane first ran (and after the device registered) are read. A file
 * that existed before then is read only for records that carry their own time, at or after it.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import type { ProvianObserver } from '../../ProvianObserver';
import type { ObserverPlugin, PECommitOutcome } from '../PluginInterface';
import type { PluginContribution, PluginPE, SessionState } from '../../types';
import { ProgramWitnessRegistry, programWitnessPath, writeLocal } from '../../program-witness';
import { toolInputOriginDrafts, stampWitness, mergeInputOrigins } from '../../origin-capture';
import { computeTurnId, TURN_ID_MAX_CHARS } from '../turn-identity';
import { readProviderRecord, type RecognizedResponse, type ProviderFormat } from './provider-formats';
import { modelUsage } from '../../model-usage';
import { sharedTurnLedger, ledgerBeside, responseClaimKeys, type TurnLedger } from '../../turn-ledger';
import { turnLineageMarkers } from '../../turn-lineage';
import type { ObservedToolCall } from '../model-proxy/parse';
import { readLauncherRecord } from '../process-lane/launcher';

export const PROVIDER_SESSION_LANE_TOOL = 'provian:transcript';
export const PROVIDER_SESSION_POLL_MS = 5_000;
export const PROVIDER_SESSION_DISCOVERY_MS = 5 * 60_000;
export const RESPONSE_SETTLE_MS = 20_000;
/** Files untouched this long are not session stores worth reading. */
export const PROVIDER_SESSION_MAX_AGE_MS = 35 * 24 * 60 * 60 * 1000;
const MAX_DEPTH = 7;
const MAX_FILES = 5_000;
const READ_SLICE = 4 * 1024 * 1024;
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.npm', '.yarn', '.pnpm-store', '.cache', 'Cache', 'Caches', 'cache',
  'CachedData', 'Code Cache', 'GPUCache', 'ShaderCache', 'logs', '.Trash', 'Trash', '.cargo', '.rustup', '.gradle',
  '.m2', '.nvm', '.pyenv', '.rbenv', '.docker', '.provian', '.local/share/Trash', 'site-packages', 'extensions',
  'IndexedDB', 'Service Worker', 'blob_storage', 'Crashpad', 'Library', 'Containers', 'Group Containers',
]);

interface FileState {
  cursor: number; dev: number; ino: number; tail: string; label: string;
  /** The file existed before this lane ran, with this many bytes: a record starting before here is
   *  history and counts only by its own time (none = never minted); every later byte is new. */
  historyBefore?: number;
}
interface Pending {
  key: string; format: ProviderFormat; provider: string; responseId: string | null; label: string;
  start: number; end: number; startOrdinal: number;
  calls: ObservedToolCall[]; model: string | null; input: number | null; output: number | null; cwd: string | null;
  lastByteAt: number;
  /** Some record of this response carried its own time. */
  timed: boolean;
}
interface State {
  watermark: number; files: Record<string, FileState>; pending: Record<string, PluginPE>;
  /** The process lane is this agent's lane: this lane reads nothing (kept across restarts). */
  stoodDown?: boolean;
}

const hash = (s: string): string => createHash('sha256').update(s).digest('hex');
const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Where session stores live without a catalog: home dot-directories and application data. */
export function defaultSessionRoots(home = os.homedir(), platform = process.platform, env = process.env): string[] {
  const roots: string[] = [];
  try {
    for (const e of fs.readdirSync(home, { withFileTypes: true })) {
      if (e.isDirectory() && e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) roots.push(path.join(home, e.name));
    }
  } catch { /* unreadable home */ }
  if (platform === 'darwin') roots.push(path.join(home, 'Library', 'Application Support'));
  if (platform === 'win32') for (const v of [env.APPDATA, env.LOCALAPPDATA]) if (v) roots.push(v);
  return roots;
}

/** A store's label for the PE: the root directory it lives under, as a plain name. Not a catalog. */
/**
 * True when an agent's machine has the process lane as its agent's lane: a launcher recorded in
 * template mode (a direct-mode launcher mints nothing), on a platform the process lane reads, and no
 * program set up on another lane (then the process lane is inert). Only then does this lane stand down.
 */
export function processLaneOwnsMachine(input: { launcherMode: 'template' | 'direct' | null; platform: NodeJS.Platform; programsOnOtherLanes: number }): boolean {
  return input.launcherMode === 'template' && (input.platform === 'linux' || input.platform === 'darwin') && input.programsOnOtherLanes === 0;
}

/** The same decision read from this machine's files, exactly as the process lane reads them: a registry
 *  that cannot be read counts as no program on another lane (the process lane then stays active too). */
/** When the launcher record was written (the moment the process lane took the agent), or null. */
export function launcherRecordedAtMs(launcherFile: string): number | null {
  try { return fs.statSync(launcherFile).mtimeMs; } catch { return null; }
}

export function processLaneOwnsFromDisk(input: { launcherFile: string; registry: { programs(): readonly unknown[] }; platform: NodeJS.Platform }): boolean {
  let programsOnOtherLanes = 0;
  try { programsOnOtherLanes = input.registry.programs().length; } catch { programsOnOtherLanes = 0; }
  return processLaneOwnsMachine({ launcherMode: readLauncherRecord(input.launcherFile)?.mode ?? null, platform: input.platform, programsOnOtherLanes });
}

export function storeLabel(file: string, roots: readonly string[]): string {
  for (const root of roots) {
    const rel = path.relative(root, file);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const top = path.basename(root) === 'Application Support' || /AppData/i.test(root) ? rel.split(path.sep)[0] : path.basename(root);
      const name = top.replace(/^\./, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
      if (name) return name;
    }
  }
  return 'session-store';
}

export class ProviderSessionPlugin implements ObserverPlugin {
  readonly name = 'provider_sessions';
  private observer!: ProvianObserver;
  private readonly statePath: string;
  private state: State;
  private queue: PluginPE[] = [];
  private files: string[] = [];
  private lastDiscovery = -Infinity;
  private lastPoll = -Infinity;
  private polling: Promise<void> | null = null;
  private readonly open = new Map<string, Pending>();
  /** Where this process has read each source to (the persisted cursor may sit earlier, at an open response). */
  private readonly readPos = new Map<string, number>();
  /** Each source's file path (a source is the path's hash). */
  private readonly paths = new Map<string, string>();
  /** The (size, mtime, ctime, inode) a source had when this process last read it through. */
  private readonly stamps = new Map<string, string>();
  private readonly context = new Map<string, { model: string | null; cwd: string | null }>();
  private deviceRegisteredAtMs: number | null = null;
  private readonly now: () => number;
  private readonly roots: () => string[];
  private readonly registry: ProgramWitnessRegistry;
  private readonly ledger: () => TurnLedger;
  private recordsRead = 0; private responsesSeen = 0; private emitted = 0; private skippedClaimed = 0;
  private lastCapture: number | null = null;

  private readonly standDown: () => boolean;
  /** When the process lane took this agent (its launcher record's time): a response ending at or after
   *  it is that lane's, even in the pass that stands this lane down. */
  private readonly standDownSinceMs: () => number | null;
  /** Set only for the pass that stands this lane down: a response ending at or after it is not minted here. */
  private passCeilingMs: number | null = null;
  /** Store sizes when the process lane was seen taking the agent (until the stand-down pass ends). */
  private takeoverSizes: Map<string, number> | null = null;
  /** This run has read session files (so a stand-down now first finishes what it read). */
  private readingThisRun = false;

  constructor(options: { home?: string; roots?: () => string[]; statePath?: string; now?: () => number; registry?: ProgramWitnessRegistry; ledger?: () => TurnLedger; standDown?: () => boolean; standDownSinceMs?: () => number | null } = {}) {
    const home = options.home ?? os.homedir();
    this.statePath = options.statePath ?? path.join(home, '.provian', 'provider-session-state.json');
    this.now = options.now ?? Date.now;
    this.roots = options.roots ?? (() => defaultSessionRoots(home));
    this.registry = options.registry ?? new ProgramWitnessRegistry(programWitnessPath(home));
    this.ledger = options.ledger ?? (options.statePath || options.home ? ledgerBeside(this.statePath) : sharedTurnLedger);
    this.standDown = options.standDown ?? (() => false);
    this.standDownSinceMs = options.standDownSinceMs ?? (() => null);
    let loaded: State | null = null;
    try { loaded = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as State; } catch { /* first run */ }
    this.state = loaded && typeof loaded.watermark === 'number' ? loaded : { watermark: this.now(), files: {}, pending: {} };
    if (!loaded) this.save();
  }

  async init(observer: ProvianObserver): Promise<void> { this.observer = observer; }
  async start(): Promise<void> { this.queue = Object.values(this.state.pending); await this.rescan(); }
  async stop(): Promise<void> { await this.polling; this.save(); }
  async finalize(): Promise<void> { this.save(); }
  setDeviceRegisteredAtMs(ms: number | null): void { this.deviceRegisteredAtMs = ms; }
  tick(_session: SessionState | null): PluginContribution | null {
    // A lane change (the process lane taking or letting go of this agent) is acted on at once. The
    // moment the process lane is seen taking the agent, every known store's size is noted (even while a
    // pass is running): an untimed response is placed by whether it starts before that size.
    const down = this.standDown();
    if (down && !this.state.stoodDown && this.takeoverSizes === null) this.takeoverSizes = this.noteSizes();
    const changed = !this.polling && down !== (this.state.stoodDown ?? false);
    if (!this.polling && (changed || this.now() - this.lastPoll >= PROVIDER_SESSION_POLL_MS)) void this.rescan();
    return null;
  }
  drainPEs(): PluginPE[] { const out = this.queue; this.queue = []; return out; }
  onCommitted(pe: PluginPE, outcome: PECommitOutcome): void {
    if (!pe.idempotencyKey) return;
    if (outcome === 'failed') { this.queue.push(pe); return; }
    delete this.state.pending[pe.idempotencyKey]; this.save();
  }
  rescan(): Promise<void> {
    return this.polling ??= this.poll().catch(err => {
      this.observer?.log('warn', 'capture.provider_sessions_pass_failed', { error: err instanceof Error ? err.message : String(err) });
    }).finally(() => { this.polling = null; });
  }
  captureHealth(): { files: number; recordsRead: number; responsesSeen: number; emitted: number; skippedClaimed: number; lastCaptureAtMs: number | null } {
    const out = { files: this.files.length, recordsRead: this.recordsRead, responsesSeen: this.responsesSeen, emitted: this.emitted, skippedClaimed: this.skippedClaimed, lastCaptureAtMs: this.lastCapture };
    this.recordsRead = 0; this.responsesSeen = 0; this.emitted = 0; this.skippedClaimed = 0;
    return out;
  }

  private save(): void { writeLocal(this.statePath, this.state); }

  /** Session roots a described program owns are read by the transcript lane, never here. */
  private describedRoots(): string[] {
    try {
      return this.registry.programs().filter(p => p.session).map(p => { try { return fs.realpathSync(p.session!.root); } catch { return p.session!.root; } });
    } catch { return []; }
  }

  private async discover(): Promise<void> {
    const roots = this.roots();
    const described = this.describedRoots();
    const floor = this.now() - PROVIDER_SESSION_MAX_AGE_MS;
    const found: string[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (found.length >= MAX_FILES) return;
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < MAX_DEPTH && !SKIP_DIRS.has(e.name)) await walk(p, depth + 1);
        } else if (e.isFile() && e.name.endsWith('.jsonl')) {
          try {
            const st = await fs.promises.stat(p);
            if (st.mtimeMs < floor) continue;
            const real = fs.realpathSync(p);
            if (described.some(r => real === r || real.startsWith(r + path.sep))) continue;
            found.push(p);
          } catch { /* vanished */ }
        }
        if (found.length >= MAX_FILES) return;
      }
      await turn();
    };
    for (const root of roots) await walk(root, 0);
    this.files = found;
    this.lastDiscovery = this.now();
  }

  /** Store labels of programs set up on the OTel or proxy lane: those lanes witness them. */
  private otherLaneLabels(): string[] {
    try {
      const norm = (n: string) => n.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
      return this.registry.programs().filter(p => p.lane === 'otel' || p.lane === 'model_proxy')
        .flatMap(p => [p.program, ...(p.processNames ?? [])]).map(norm).filter(Boolean);
    } catch { return []; }
  }

  private async poll(): Promise<void> {
    this.lastPoll = this.now();
    this.passCeilingMs = null;
    const down = this.standDown();
    if (down && this.state.stoodDown) return;
    if (down && !this.readingThisRun) {
      // Standing down from the start of a run: nothing was being read here, so nothing is read now (the
      // process lane witnesses commands from its own start).
      this.open.clear(); this.readPos.clear(); this.stamps.clear(); this.state.files = {}; this.files = [];
      this.state.stoodDown = true; this.save();
      return;
    }
    // The pass that stands this lane down mints only responses that ended before the process lane took
    // the agent (that lane mints the commands of every later one).
    // It walks the stores again first, so a session file started since the last walk is read too.
    if (down) { this.passCeilingMs = this.standDownSinceMs() ?? this.now(); this.lastDiscovery = -Infinity; this.takeoverSizes ??= this.noteSizes(); }
    if (!down && this.state.stoodDown) {
      // The process lane let go (it is inert within a second of the change; this is seen within one
      // tick): read what is written from now on, nothing from before.
      this.state.stoodDown = false;
      this.state.files = {}; this.state.watermark = this.now(); this.files = []; this.lastDiscovery = -Infinity;
    }
    if (this.now() - this.lastDiscovery >= PROVIDER_SESSION_DISCOVERY_MS) await this.discover();
    const roots = this.roots();
    // Read every poll, so a program described or set up on another lane leaves this lane at once.
    const described = this.describedRoots();
    const otherLane = this.otherLaneLabels();
    for (const file of this.files) {
      const label = storeLabel(file, roots);
      let real = file; try { real = fs.realpathSync(file); } catch { /* vanished */ }
      if (otherLane.some(n => n === label || n.startsWith(label + '-') || n.split('-')[0] === label)
        || described.some(r => real === r || real.startsWith(r + path.sep))) { this.leaveToOtherLane(file, roots); continue; }
      // One file the lane cannot read never stops the pass (nor a stand-down that needs it to finish).
      try { await this.readFile(file, roots); } catch (err) {
        this.observer?.log('debug', 'capture.provider_sessions_file_unreadable', { error: err instanceof Error ? err.message : String(err) });
      }
      await turn();
    }
    // Responses whose file has been quiet long enough are complete.
    for (const [source, p] of [...this.open]) if (this.now() - p.lastByteAt >= RESPONSE_SETTLE_MS) this.close(source);
    this.readingThisRun = !down;
    if (down) {
      // The process lane becomes this agent's lane (it witnesses commands first seen from now on): this
      // last pass read everything written so far; every response still open is complete as read, then
      // this lane reads nothing more.
      for (const source of [...this.open.keys()]) this.close(source);
      this.open.clear(); this.readPos.clear(); this.stamps.clear(); this.state.files = {}; this.files = [];
      this.state.stoodDown = true;
    }
    this.passCeilingMs = null;
    if (down) this.takeoverSizes = null;
    this.save();
  }

  /** Each known store's size now (the stand-down pass places untimed responses against it). */
  private noteSizes(): Map<string, number> {
    const sizes = new Map<string, number>();
    for (const file of this.files) { try { sizes.set(hash(file), fs.statSync(file).size); } catch { /* vanished */ } }
    return sizes;
  }

  /**
   * In the pass that stands this lane down: did this response end before the process lane took the
   * agent? A timed response by its own time; an untimed one by whether it starts before its store's
   * size when the takeover was seen. An untimed response in a store not known then cannot be placed,
   * so it is left to the process lane (never minted twice).
   */
  private beforeTakeover(source: string, p: Pending, ceilingMs: number): boolean {
    if (p.timed) return p.end < ceilingMs;
    const size = this.takeoverSizes?.get(source);
    return size !== undefined && p.startOrdinal < size;
  }

  /** Another lane witnesses this store: drop what is open and keep the cursor at its end, so nothing
   *  written meanwhile is read here if the store comes back to this lane. */
  private leaveToOtherLane(file: string, roots: readonly string[]): void {
    const source = hash(file);
    this.open.delete(source); this.readPos.delete(source); this.stamps.delete(source);
    try {
      const st = fs.statSync(file);
      // Every byte up to here is the other lane's: if this store comes back, it is history.
      this.state.files[source] = { cursor: st.size, dev: st.dev, ino: st.ino, tail: this.tailHash(file, st.size), label: storeLabel(file, roots), historyBefore: st.size };
    } catch { delete this.state.files[source]; }
  }

  /** Once nothing is open in a source, its persisted cursor moves to where this run has read it, so a
   *  later rewrite (or restart) knows every byte before it was already read. */
  private advanceCursor(source: string): void {
    const fsState = this.state.files[source]; const read = this.readPos.get(source); const file = this.paths.get(source);
    if (!fsState || read === undefined || !file || this.open.has(source) || read <= fsState.cursor) return;
    try { fsState.tail = this.tailHash(file, read); fsState.cursor = read; } catch { /* re-read later */ }
  }

  private async readFile(file: string, roots: readonly string[]): Promise<void> {
    const source = hash(file);
    this.paths.set(source, file);
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return; }
    const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    // Nothing changed since this process last read it through: no reopen, no hashing.
    if (this.stamps.get(source) === stamp) return;
    let fsState = this.state.files[source];
    if (!fsState) {
      // A file created after this lane started is read whole. One that existed before is read only when
      // written since, and then only for records carrying their own time at or after the start: a
      // change time moves on any write, so only a birth time proves a file is new.
      const born = st.birthtimeMs > 0 && st.birthtimeMs >= this.state.watermark;
      const written = st.mtimeMs >= this.state.watermark;
      // Read from the start only when written since; read from its end, every byte after is new. The
      // bytes it held at first sight stay history, even if the file is later rewritten and re-read.
      fsState = this.state.files[source] = { cursor: born || written ? 0 : st.size, dev: st.dev, ino: st.ino, tail: '', label: storeLabel(file, roots), ...(!born ? { historyBefore: st.size } : {}) };
      if (!born && !written) { fsState.tail = this.tailHash(file, st.size); this.stamps.set(source, stamp); return; }
    }
    let replay = false;
    if (st.dev !== fsState.dev || st.ino !== fsState.ino || st.size < fsState.cursor || (fsState.cursor > 0 && this.tailHash(file, fsState.cursor) !== fsState.tail)) {
      // Rewritten or replaced: read it again from the start; the ledger keeps what was already witnessed,
      // and what was read before counts only by its own time (an untimed record there is never new).
      Object.assign(fsState, { cursor: 0, dev: st.dev, ino: st.ino, tail: '', historyBefore: Math.max(fsState.historyBefore ?? 0, fsState.cursor) });
      this.open.delete(source); this.readPos.delete(source); replay = true;
    }
    const from = Math.max(fsState.cursor, this.readPos.get(source) ?? 0);
    if (st.size <= from) { this.stamps.set(source, stamp); return; }
    const fd = fs.openSync(file, 'r');
    try {
      let position = from; let carry = Buffer.alloc(0);
      while (position < st.size) {
        const chunk = Buffer.alloc(Math.min(READ_SLICE, st.size - position));
        const n = fs.readSync(fd, chunk, 0, chunk.length, position);
        if (!n) break;
        position += n; carry = Buffer.concat([carry, chunk.subarray(0, n)]);
        let nl: number; let offset = position - carry.length;
        while ((nl = carry.indexOf(10)) >= 0) {
          const line = carry.subarray(0, nl); const lineStart = offset; offset += nl + 1; carry = carry.subarray(nl + 1);
          let record: unknown = null;
          try { record = JSON.parse(line.toString('utf8')); } catch { /* not a record */ }
          this.consume(source, fsState, record, lineStart, replay);
        }
        await turn();
      }
      // The cursor never passes the start of a response still being written, so a restart re-reads it.
      const open = this.open.get(source);
      const readTo = position - carry.length;
      if (readTo > from && open) open.lastByteAt = this.now();
      this.readPos.set(source, readTo);
      fsState.cursor = open ? Math.min(open.startOrdinal, readTo) : readTo;
      fsState.tail = this.tailHash(file, fsState.cursor);
      // A same-size rewrite inside one clock tick would not move the stamp: only a settled file is skipped.
      if (this.now() - Math.max(st.mtimeMs, st.ctimeMs) >= 2_000 || Date.now() - Math.max(st.mtimeMs, st.ctimeMs) >= 2_000) this.stamps.set(source, stamp);
    } finally { fs.closeSync(fd); }
  }

  private tailHash(file: string, upTo: number): string {
    if (upTo <= 0) return '';
    const len = Math.min(4096, upTo); const b = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, b, 0, len, upTo - len); } finally { fs.closeSync(fd); }
    return hash(b.toString('base64'));
  }

  /** One record: extend, close or open the source's response. `lineStart` is the record's byte offset. */
  private consume(source: string, fsState: FileState, record: unknown, lineStart: number, replay: boolean): void {
    if (record === null) return;
    this.recordsRead++;
    const ctx = this.context.get(source) ?? { model: null, cwd: null };
    const reading = readProviderRecord(record);
    const own = recordTime(record);
    // A record with no time of its own is placed when it is read; in a file's history (bytes it held
    // when this lane first saw it, or read before a rewrite) it is never placed after the lane started.
    const at = Math.min(own ?? (lineStart < (fsState.historyBefore ?? 0) ? 0 : this.now()), this.now());
    if (reading.kind === 'other') {
      if (reading.model) ctx.model = reading.model;
      if (reading.cwd) ctx.cwd = reading.cwd;
      this.context.set(source, ctx);
      return;
    }
    const open = this.open.get(source);
    if (reading.kind === 'usage') {
      if (open && open.input === null && open.output === null) { open.input = reading.inputTokens; open.output = reading.outputTokens; }
      return;
    }
    const r: RecognizedResponse = reading.response;
    if (reading.cwd) ctx.cwd = reading.cwd;
    if (r.model) ctx.model = r.model;
    this.context.set(source, ctx);
    const continues = open && open.format === r.format && (r.responseId ? open.responseId === r.responseId : r.item && open.responseId === null);
    if (open && !continues) this.close(source);
    const cur = continues ? open! : this.openResponse(source, fsState, r, at, lineStart, replay);
    this.responsesSeen += continues ? 0 : 1;
    for (const c of r.calls) {
      if (c.id && cur.calls.some(x => x.id === c.id)) continue;
      cur.calls.push(c);
    }
    cur.end = Math.max(cur.end, at);
    if (own !== null) cur.timed = true;
    cur.model = r.model ?? cur.model ?? ctx.model;
    cur.cwd = cur.cwd ?? ctx.cwd;
    // A store that saves each block of a response repeats its usage; the latest is the response's own.
    if (r.inputTokens !== null) cur.input = r.inputTokens;
    if (r.outputTokens !== null) cur.output = Math.max(cur.output ?? 0, r.outputTokens);
    if (!r.item && !r.responseId) this.close(source); // a whole response with no id is complete as read
  }

  private openResponse(source: string, fsState: FileState, r: RecognizedResponse, at: number, startOrdinal: number, replay: boolean): Pending {
    const p: Pending = {
      key: '', format: r.format, provider: r.provider, responseId: r.responseId, label: fsState.label,
      start: at, end: at, startOrdinal, calls: [], model: null, input: null, output: null, cwd: null, lastByteAt: this.now(), timed: false,
    };
    // A rewritten file's responses with no id cannot be told from the ones already read: skip them.
    p.key = r.responseId ? `rs:${r.provider}:${r.responseId}` : replay ? '' : `sf:${source}:${startOrdinal}`;
    this.open.set(source, p);
    return p;
  }

  private close(source: string): void {
    const p = this.open.get(source);
    this.open.delete(source);
    this.advanceCursor(source);
    if (!p || !p.calls.length || !p.key) return;
    const floor = Math.max(this.state.watermark, this.deviceRegisteredAtMs ?? 0);
    if (p.end < floor) return;
    // Once the takeover is seen, every pass (the stand-down pass, or one already running) leaves the
    // process lane what is its own.
    const ceiling = this.passCeilingMs ?? (this.takeoverSizes !== null ? this.standDownSinceMs() ?? this.now() : null);
    if (ceiling !== null && !this.beforeTakeover(source, p, ceiling)) return;
    if (p.start < floor) p.start = p.end;
    const callIds = p.calls.map(c => c.id).filter((id): id is string => !!id);
    const claimKeys = responseClaimKeys(p.provider, p.responseId, callIds);
    if (!claimKeys.length) claimKeys.push(`f:${hash(p.key)}`);
    const turnId = computeTurnId(callIds, 'ps:' + hash(p.key)).slice(0, TURN_ID_MAX_CHARS);
    const markers = turnLineageMarkers(p.calls, p.cwd);
    if (!this.ledger().claim(claimKeys, { turn_id: turnId, at: p.end, provider: p.provider, ...markers })) { this.skippedClaimed++; return; }
    const witness = this.observer.observerDeviceWitness();
    let origins: NonNullable<PluginPE['input_origins']> = [];
    for (const c of p.calls) origins = mergeInputOrigins(origins, toolInputOriginDrafts(c.name, c.input).map(d => stampWitness(d, witness))) ?? [];
    const usage = modelUsage(p.model ? [p.model] : [], p.input, p.output);
    const total = p.input !== null && p.output !== null ? p.input + p.output : null;
    const idempotencyKey = 'ps_' + hash(turnId);
    const pe: PluginPE = {
      actionType: 'agent_tool_orchestration',
      description: `${p.label} — ${p.calls.length} tool call(s)`,
      ...(origins.length ? { input_origins: origins } : {}),
      metadata: {
        tool: PROVIDER_SESSION_LANE_TOOL, source: 'transcript', harness: p.label, program: p.label,
        capture_unit: 'model_response', capture_format: p.format, provider: p.provider, turn_id: turnId,
        tool_count: p.calls.length, tool_names: [...new Set(p.calls.map(c => c.name))].slice(0, 50),
        ...(usage ? { model_usage: usage } : {}),
      },
      compute: {
        duration_ms: Math.max(p.end - p.start, 1), tokens_processed: total, records_processed: null, output_cardinality: null,
        cpu_seconds: null, memory_peak_mb: null, energy_joules: null, gpu_seconds: null, model_parameters: null, framework: p.provider, hardware_class: null,
      },
      windowStart: p.start, windowEnd: Math.max(p.end, p.start + 1), occurredAtMs: p.end,
      identityDecided: true, idempotencyKey,
    };
    this.state.pending[idempotencyKey] = pe; this.queue.push(pe); this.save();
    this.ledger().settle(turnId);
    this.emitted++; this.lastCapture = this.now();
  }
}

/** A record's own time, when it carries one at a conventional key. */
function recordTime(record: unknown): number | null {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const r = record as Record<string, unknown>;
  for (const k of ['timestamp', 'created_at', 'createdAt', 'createTime', 'created', 'time', 'ts']) {
    const v = r[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
    if (typeof v === 'string') { const t = Date.parse(v); if (Number.isFinite(t)) return t; }
  }
  return null;
}
