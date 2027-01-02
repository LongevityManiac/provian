import { miss, ongoing, recorded, TOOL_WITNESS_IDLE_MS, type Recognition } from '../../transcript-health';
/**
 * The provider-format session lane: tool-calling model responses found in the session stores of the
 * known AI tools on this machine (`ai-tools.ts`), read by the AI providers' own formats — no program
 * description or setup step.
 *
 * Where it looks: line-delimited JSON files (`.jsonl`) under the home directory's dot-directories and
 * the platform's application-data directories, a bounded walk that skips caches, package trees and
 * this machine's own Provian state, every PROVIDER_SESSION_DISCOVERY_MS; a directory that already holds a
 * recognized store is listed again every pass, so a new session there is read at once. A file becomes a session store only by holding a record the
 * provider-format reader (`provider-formats.ts`) recognizes; every other line is ignored. A store a
 * program already DESCRIBED for the transcript lane is left to that lane, and so is the store of a
 * program set up on the OTel or proxy lane: one program, one lane. On an agent's machine its session
 * files are its lane once they are recognized (`agent-lane-claim.ts`): while the process lane holds the
 * machine this lane reads but mints nothing, and the first live tool-calling response it recognizes in
 * the agent's own store (one named for the agent's launcher program) moves the machine to the session
 * files at a single cut, at the end of that pass. Only the agent's own store takes a machine nothing has
 * claimed while a process-lane launcher is recorded (with none, no process lane competes, and a live
 * recognized store takes it). A response open at the cut, or begun at or before it, is before it; the process lane mints no
 * command after it. Nothing mints twice.
 *
 * Written live, or never minted. A response mints only when every record of it was written live, by
 * the program that owns the store, running on this machine when the record was written:
 * - its record carries its own time (an untimed record cannot be shown to be live);
 * - a store first seen holding bytes counts them only when it was born after this lane started, and
 *   then only records whose own time is at or after its birth (a copied-in file keeps its records' old
 *   times; one copied keeping its birth time is older than the lane). Where the filesystem gives no
 *   birth time the store counts as born when it was written since the lane started, and its records
 *   must be timed after the discovery before the one that found it;
 * - a record appended later must be timed after the store's last observed change (less the time a
 *   program may hold a record before writing it) and not after the moment it was read;
 * - bytes the lane already read never count again: a rewritten, replaced or edited store is read on
 *   only from where the lane had read to, whatever its records' times say;
 * - the store belongs to a known AI tool (`ai-tools.ts`: `~/.claude` is Claude Code's, `~/.codex` is
 *   Codex's), and a process OF THAT TOOL, recognized by its own executable or by a runtime running the
 *   tool's own package (never by a directory's name, so `~/.launchd` or `~/.systemd` belongs to no
 *   tool), other than this daemon, was running when each record was written: the lane reads the process
 *   table every pass and keeps when it saw each tool running (`ProgramSightings`), from the moment the
 *   OS says the process started where it says, so a short headless session read after it ended still
 *   mints, every response of it. A new store's records may predate its file's birth (a headless run
 *   writes its file after its first response) back to when that tool's process started, never more than
 *   LIVE_WRITE_LAG_MS before the birth. A record written while the daemon was not observing (stopped, or
 *   the table unreadable for longer than SIGHTING_MERGE_GAP_MS) has no sighting and never mints. A
 *   response the sightings cannot decide yet (the table not read since, or unreadable) waits, before the
 *   cursor, and is decided on a later pass; it is never refused for that.
 * A response that fails any of these is read, logged at debug with its reason, counted, and never
 * minted.
 *
 * Grok Build's desktop app keeps its agents' steps in a SQLite key-value table, not a file: its
 * `state.vscdb` (`cursorDiskKV`, one `bubbleId:` row per step, replaced in place as a step runs). That
 * table is read the same way, read-only and never held open: from its last row when first seen, then
 * each row written since (a replaced row comes back as a new last row), each finished tool step a
 * record timed at its completion. The same liveness, sightings and once-only rules apply.
 *
 * Its newer versions hand each chat to an agent host that keeps it in its own SQLite file
 * (`~/.grok/agent-host-daemon/sessions/<id>/session.sqlite`): `agentHost:prompt:<n>` rows name, in
 * order, the content-addressed blob of each chat message, and an assistant message that calls tools is
 * one response. A message carries no time of its own; the session's own last-write time
 * (`listingProjection.updatedAtMs`, which the app sets on every write) stands for each message read
 * from it, so a copied-in or imported session, its time old, is refused as before. Because that time is
 * the session's, not the message's, only what the lane reads as it is written counts: a session the
 * lane found already there when it first saw the folder, one the app imported (its origin not the agent
 * host's own), and one created while the lane was not reading (a pass more than AGENT_HOST_PASS_GAP_MS
 * after the one before) are history, read on only from their end; and messages written while the lane
 * was not reading are skipped, never read. The lane counts a chat by the app's own message numbers,
 * never by row: a number it has passed over is never read again, however the app rewrites or renumbers
 * that row; and a chat whose messages below that point change at all (an insert, deletion, edit or
 * renumbering, which may move older work past it) is passed over to its end, nothing in it read that
 * pass. A message whose blob another message names too (in that chat or any other, or any chat the lane
 * indexed before, deleted since or not: a message re-appended, a chat duplicated) is a copy and passed over: a model's new response names a blob of its
 * own, its call ids its own. An edited prompt answered again is missed, never minted. Its program is the desktop app's: it mints only while the app runs.
 *
 * What it mints: one `agent_tool_orchestration` PE per model response that calls a tool — the lane
 * groups a response a store saved block by block (one response id) or item by item (consecutive call
 * items, until a tool output, reasoning or message item ends it), and emits it
 * when the next response starts or the file has been quiet for RESPONSE_SETTLE_MS. The PE carries the
 * transcript lane's marker (`source: transcript`), the recognized format, the tool count and names,
 * privacy-hashed origins, and `model_usage` (model id and token counts when the store saved them;
 * never estimated).
 *
 * Once: every response is claimed in the machine's turn ledger under its response id and tool-call
 * ids (or, with neither, a digest of its own records, so a copy or a rename is the same response)
 * before it is emitted, so a response another lane already witnessed is never emitted again; its relay
 * turn id is the cross-lane call-id anchor.
 *
 * The recorder: given an `activity` sink, the lane also hands it each live record and each complete
 * response, tool-calling or not, for the person's own activity ledger. That never changes what mints.
 * With `recordOnly` that is all the lane does: it claims nothing, decides nothing and makes no PE. It then
 * reads every store (no wallet, no registered device), or, with `otherLanes`, exactly the stores this lane
 * leaves to another lane, for the person's record beside the lane that witnesses them.
 */
import { SeenBlobs } from './agent-host-seen';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash, type Hash } from 'crypto';
import type { ProvianObserver } from '../../ProvianObserver';
import type { ObserverPlugin, PECommitOutcome } from '../PluginInterface';
import type { PluginContribution, PluginPE, SessionState } from '../../types';
import { ProgramWitnessRegistry, programWitnessPath, writeLocal } from '../../program-witness';
import { toolInputOriginDrafts, stampWitness, mergeInputOrigins } from '../../origin-capture';
import { computeTurnId, TURN_ID_MAX_CHARS } from '../turn-identity';
import { readProviderRecord, type RecognizedResponse, type ProviderFormat, type RecordReading } from './provider-formats';
import { modelUsage } from '../../model-usage';
import { sharedTurnLedger, ledgerBeside, responseClaimKeys, type TurnLedger } from '../../turn-ledger';
import { sessionContentLedgerFor, sessionIdsForFile, type SessionContentLedger } from '../../../session-content';
import { turnLineageMarkers } from '../../turn-lineage';
import type { ObservedToolCall } from '../model-proxy/parse';
import { readLauncherRecord } from '../process-lane/launcher';
import type { SessionLaneClaim } from '../../agent-lane-wiring';
import { AGENT_LANE_UNREADABLE_GRACE_MS } from '../../agent-lane-claim';
import { defaultProcessLister, fileBirthMs, processListReadAt, ProgramSightings, sightingsVerdict, LIVE_CLOCK_SKEW_MS, LIVE_WRITE_LAG_MS, type LivenessRefusal, type ProcessLister, type SightingsState } from '../../running-programs';
import { KNOWN_AI_TOOLS, aiToolsForStore, runningAiTools, type AiToolIdentity } from '../../ai-tools';
import { sqliteAvailability, withReadOnlyDb } from './record-store';
import type { SessionActivity } from '../../../recorder/session-activity';

export const PROVIDER_SESSION_LANE_TOOL = 'provian:transcript';
export const PROVIDER_SESSION_POLL_MS = 5_000;
export const PROVIDER_SESSION_DISCOVERY_MS = 5 * 60_000;
export const RESPONSE_SETTLE_MS = 20_000;
/** Rows of a table store read in one pass (the rest are read on the next). */
export const TABLE_STORE_ROWS_PER_PASS = 2_000;
/** Rows a table store remembers it read (by key and content), so an unchanged row read again is skipped. */
const TABLE_SEEN_ROWS = 5_000;
/** Rows read again below the table's end when its last rows were deleted (new rows then take lower ids). */
export const TABLE_STORE_LOOKBACK_ROWS = 500;
/** Files untouched this long are not session stores worth reading. */
export const PROVIDER_SESSION_MAX_AGE_MS = 35 * 24 * 60 * 60 * 1000;
/** A line longer than this is skipped to its end, never held in memory (real session records are a few MB at most). */
export const PROVIDER_SESSION_MAX_RECORD_BYTES = 16 * 1024 * 1024;
const MAX_DEPTH = 7;
const MAX_FILES = 5_000;
const READ_SLICE = 4 * 1024 * 1024;
export const SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', '.hg', '.svn', '.npm', '.yarn', '.pnpm-store', '.cache', 'Cache', 'Caches', 'cache',
  'CachedData', 'Code Cache', 'GPUCache', 'ShaderCache', 'logs', '.Trash', 'Trash', '.cargo', '.rustup', '.gradle',
  '.m2', '.nvm', '.pyenv', '.rbenv', '.docker', '.provian', '.local/share/Trash', 'site-packages', 'extensions',
  'IndexedDB', 'Service Worker', 'blob_storage', 'Crashpad', 'Library', 'Containers', 'Group Containers',
]);

interface FileState {
  /** Where a restart reads on from: the start of a response still open, else `readTo`. */
  cursor: number; dev: number; ino: number; tail: string; label: string;
  /** Every byte before here was read once: none is read for a mint again (a rewrite is read on from here). */
  readTo?: number;
  /** The file's modification time when the lane last read it: a record appended after it counts only
   *  when timed after it (less LIVE_WRITE_LAG_MS). */
  seenMtimeMs?: number;
  /** Responses starting at or after `cursor` (by their first byte) that a time check refused when first
   *  read: a restart re-reads them and keeps that verdict. */
  refusedStarts?: Record<string, LivenessRefusal>;
  /** Earlier builds: the open response's verdict. No longer read. */
  openRefusal?: LivenessRefusal | null;
  /** Earlier versions: bytes held at first sight. No longer read. */
  historyBefore?: number;
}
interface Pending {
  format: ProviderFormat; provider: string; responseId: string | null; label: string; item: boolean;
  start: number; end: number; startOrdinal: number;
  calls: ObservedToolCall[]; model: string | null; input: number | null; output: number | null; cwd: string | null; host: string | null;
  lastByteAt: number;
  /** The response's own records, digested: its identity when it carries no response or call id. */
  content: Hash;
  /** Why a record of this response failed a time check (null: none did). */
  refusal: LivenessRefusal | null;
  /** Its records' own times: each must fall where a process of the store's program was seen running. */
  times: number[];
  /** Open when the cut was applied: before the cut, never minted. */
  preCut?: boolean;
}
interface State {
  // Short-lived, machine-only hints. A candidate cannot establish identity or change lanes.
  candidates?: { store: string; seen: number }[];
  watermark: number; files: Record<string, FileState>; pending: Record<string, PluginPE>;
  /** The lane claim cannot be read: this lane reads nothing (kept across restarts). */
  stoodDown?: boolean;
  /** Local setup feedback only. Never used for lane selection or pricing. */
  recordedAgentToolMs?: number;
  /** The cut (the machine's move from the process lane) this lane has applied to its stores. */
  cutApplied?: number;
  /** Earlier versions: a discovery right after a cut. No longer read. */
  cutDiscovery?: boolean;
  /** When the lane last discovered stores: a store first found after it was created since. */
  lastDiscoveryAtMs?: number;
  /** When the lane saw each watched program running (see `ProgramSightings`). */
  sightings?: SightingsState;
  /** Table stores (Grok Build's desktop app): the row read to, and when the last read began. */
  tables?: Record<string, TableState>;
  /** When the lane first saw the desktop agent host's sessions folder: a chat created before it is history. */
  agentHostSeenAt?: number;
  /** When the lane last read the agent host's sessions: a longer gap than AGENT_HOST_PASS_GAP_MS was not read live. */
  agentHostPassAt?: number;
  /** `otherLanes`: which programs' stores this reader was reading. */
  otherLanes?: string;
  /** Per listed AI tool: what was read from its stores since it last yielded a witnessed response. */
  toolWitness?: Record<string, ToolWitnessState>;
  /** Listed AI tools with session files or folders the latest pass could not open. */
  unreadable?: string[];
  /** When a live response was last read from a program that is no listed AI tool. The recorder does not count it. */
  unlistedAt?: number;
}
/**
 * Whether a listed AI tool's stores still yield what they are read for. Records naming tool calls that give
 * no tool-calling response, with no recognized one among them, or responses refused because the tool was
 * never seen running, mean its work is being written but not witnessed: the reader or the tool's
 * recognition no longer fits it.
 */
interface ToolWitnessState extends Recognition {
  /** Records naming a tool call that gave no tool-calling response, since the last recognized tool-calling
   *  response: how many, and when the first and the latest were read. */
  unread: number; unreadSince?: number; unreadLastAt?: number;
  /** Records longer than PROVIDER_SESSION_MAX_RECORD_BYTES, skipped unread: how many, and when the latest was. */
  skipped?: number; skippedAt?: number;
}
interface TableState {
  rowid: number; readAt: number; label: string;
  /** The table's last row when the lane first saw it: every row up to it is history, never read. */
  floor?: number;
  /** When the lane first saw the table: a record timed before it is history, wherever its row sits now. */
  seenAt?: number;
  /** The row at `rowid` when it was read (key and content digest): read again only once replaced. */
  lastKey?: string; lastDigest?: string;
  /** An agent host chat counts by its own message numbers (`rowid` the last one done with): the last one
   *  read; the first one a live pass reads (any between were written while the lane was not reading,
   *  never read); the chat's time when the last was read; the blob each message past `rowid` named when
   *  it was read (a restart reads again only those, and only while they still name it); and the time
   *  verdicts of responses read but not yet done with, by their first message. */
  readTo?: number; next?: number; readToAt?: number; held?: Record<string, string>; refusedStarts?: Record<string, LivenessRefusal>;
  /** A digest of every message numbered below `next` (number and blob) when last read: any change there
   *  (an insert, deletion, edit or renumbering) may move older work past `next`, so nothing is read then. */
  prefix?: string;
}
/** How the records one read of one file is judged live. */
interface ReadWindow {
  /** Records starting before here were read before a restart: a response there keeps the time verdict
   *  it had when first read (`refusedStarts`). */
  rereadEnd: number; refusedStarts: Record<string, LivenessRefusal>;
  /** A new record is live only when timed in [floor, upper]; below the floor it is refused with `belowFloor`. */
  floor: number; upper: number; belowFloor: LivenessRefusal;
  /** Every new record of this read is refused for this reason. */
  fixedRefusal: LivenessRefusal | null;
}

/** A file or folder that is there and can't be opened, as opposed to one that is gone. */
const cannotOpen = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^E[A-Z]+$/.test(code) && code !== 'ENOENT' && code !== 'ENOTDIR';
};
/** Whether a database store there can be read: throws when this Node.js can't. One untouched for as long as a session file no longer worth reading is passed over. */
const databaseReadable = (st: fs.Stats, db: string): boolean => {
  const sqlite = sqliteAvailability();
  if (sqlite.available) return true;
  let at = st.mtimeMs;
  try { at = Math.max(at, fs.statSync(db + '-wal').mtimeMs); } catch { /* no write-ahead log */ }
  if (Date.now() - at > PROVIDER_SESSION_MAX_AGE_MS) return false;
  throw new Error(sqlite.reason);
};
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

/**
 * Where Grok Build's desktop app keeps its agents' steps: `state.vscdb` in its user-data directory
 * (still named `Cursor` after the app's former name; `Grok Build` should a later version rename it).
 */
/** A listed tool whose stores kept giving records that name tool calls, none read as a call, this many over at
 *  least this long (first to latest, so a tool left idle never counts), is unread. */
export const UNREAD_RECORDS_MIN = 20;
export const UNREAD_MIN_MS = 10 * 60_000;
/** A key that names a tool call, wherever it sits in a record. */
const CALL_SHAPED = /"(?:tool_use|tool_calls|tool_call|toolCall|toolCallId|tool_use_id|function_call|functionCall|call_id)"/;
/** A record's references to a call by id (a tool's result, a progress update). */
const CALL_REFERENCE = /"(?:toolCallId|tool_use_id|tool_call_id|call_id)"\s*:\s*"([^"]{1,200})"/g;
/** How many recognized call ids each tool keeps, so a record about one of them is known to be read. */
const KNOWN_CALLS_MAX = 4_000;
/** Records a tool keeps about its own requests, carrying earlier calls as history: never its work itself. */
const CALL_HISTORY_TYPES: ReadonlySet<string> = new Set(['api-request-blob', 'data-flow-records']);
/**
 * A record that names a tool call yet gave no tool-calling response: work written in a shape the readers
 * no longer fit, whether the reader saw nothing in it or read a response and found no call (a renamed call
 * block inside an envelope it still knows). A record that only refers to calls the reader already
 * recognized (their results, their progress) does not count; any other that names calls is rare between
 * two recognized tool-calling responses, and every one of those resets the count.
 */
export function unreadCallRecord(record: unknown, text: string, reading: RecordReading, knownCalls: ReadonlySet<string> = new Set()): boolean {
  if (reading.kind === 'usage' || (reading.kind === 'response' && reading.response.calls.length)) return false;
  const type = typeof record === 'object' && record !== null ? (record as { type?: unknown }).type : undefined;
  if (typeof type === 'string' && CALL_HISTORY_TYPES.has(type)) return false;
  if (!CALL_SHAPED.test(text)) return false;
  // A result or progress update of calls the reader already recognized was read: the work is witnessed.
  const refs = [...text.matchAll(CALL_REFERENCE)].map(m => m[1]);
  return !(refs.length > 0 && refs.every(id => knownCalls.has(id)));
}
export { NOT_RUNNING_RESPONSES_MIN, NOT_RUNNING_MIN_MS, TOOL_WITNESS_IDLE_MS } from '../../transcript-health';
/** Refusals that mean the tool's program was not recognized running (not a hand-written or copied record). */
const NOT_RUNNING_REFUSALS: ReadonlySet<LivenessRefusal> = new Set(['program_not_running']);

/** A listed AI tool whose work is being written but not witnessed, and why. */
export interface UnwitnessedTool { tool: string; reason: 'records_unread' | 'not_seen_running'; since_ms: number }

/** The program the desktop chat stores belong to, named on every record they yield (their folder is still named Cursor). */
export const GROK_BUILD_DESKTOP_LABEL = 'grok-build';
/** The names the desktop stores go by, for the other-lane check (the folder's own name, then the program's). */
const GROK_BUILD_DESKTOP_NAMES: readonly string[] = ['cursor', GROK_BUILD_DESKTOP_LABEL];
/** Agent host sessions read in one pass at most (the most recently written first). */
export const AGENT_HOST_SESSIONS_MAX = 200;
/** Agent host chats whose messages are indexed (to tell a copied message from a new one) at most: with
 *  more than this, no chat's new messages are read (a copy could not be told apart). */
export const AGENT_HOST_INDEX_MAX = 5_000;
const AGENT_HOST_SEEN_SAVE_MS = 60_000;
/** A pass this long after the one before means the lane was not reading the agent host meanwhile. */
export const AGENT_HOST_PASS_GAP_MS = 2 * 60_000;

/** Where Grok Build's desktop agent host keeps one SQLite file per chat (null: no such folder). */
export function grokBuildAgentHostSessionsDir(home = os.homedir()): string {
  return path.join(home, '.grok', 'agent-host-daemon', 'sessions');
}

/** Every agent host chat file, most recently written first (null: the folder does not exist); at most AGENT_HOST_INDEX_MAX + 1. `closed` hears of a folder or chat that is there and can't be opened. */
export function grokBuildAgentHostSessions(dir: string, closed: (err: unknown) => void = () => undefined): string[] | null {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { closed(err); return null; }
  const out: Array<{ db: string; at: number }> = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const db = path.join(dir, e.name, 'session.sqlite');
    let at = 0;
    try { at = fs.statSync(db).mtimeMs; } catch (err) { closed(err); continue; }
    try { at = Math.max(at, fs.statSync(db + '-wal').mtimeMs); } catch { /* no write-ahead log */ }
    out.push({ db, at });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, AGENT_HOST_INDEX_MAX + 1).map(x => x.db);
}

export function grokBuildDesktopStores(home = os.homedir(), platform = process.platform, env = process.env): string[] {
  const base = platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : platform === 'win32' ? env.APPDATA ?? null : path.join(home, '.config');
  if (!base) return [];
  return ['Cursor', 'Grok Build'].map(n => path.join(base, n, 'User', 'globalStorage', 'state.vscdb'));
}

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
export function processLaneOwnsFromDisk(input: { launcherFile: string; registry: { programs(): readonly unknown[] }; platform: NodeJS.Platform }): boolean {
  let programsOnOtherLanes = 0;
  try { programsOnOtherLanes = input.registry.programs().length; } catch { programsOnOtherLanes = 0; }
  return processLaneOwnsMachine({ launcherMode: readLauncherRecord(input.launcherFile)?.mode ?? null, platform: input.platform, programsOnOtherLanes });
}

/**
 * The names a store's location gives it: the directory a program keeps under the home directory
 * (`~/.<program>`), or, inside a directory shared by many programs, the program's own directory there
 * (`~/.config/<program>`, `~/.local/share/<program>`, `~/.local/state/<program>`,
 * `Application Support/<program>`, `AppData/<program>`). Never a directory below the program's own
 * (one named for a working directory or a session is not the program's name).
 */
export function storeNames(file: string, roots: readonly string[]): string[] {
  const norm = (n: string) => n.replace(/^\./, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  for (const root of roots) {
    const rel = path.relative(root, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const dirs = rel.split(path.sep).slice(0, -1);
    const top = path.basename(root);
    let names: string[];
    if (top === 'Application Support' || /AppData/i.test(root) || top === '.config') names = dirs.slice(0, 1);
    else if (top === '.local') names = dirs[0] === 'share' || dirs[0] === 'state' ? dirs.slice(1, 2) : [];
    else names = [top];
    return names.map(norm).filter(Boolean);
  }
  return [];
}

/**
 * Every program name the roots give, as `storeNames` gives it to a store there: each program's own
 * directory inside a shared directory, and the program a home dot-directory names. These are the names
 * the lane looks for in the process table each pass, so a store that appears anywhere under a root
 * finds its program already watched when its first record was written.
 */
export async function programDirNames(roots: readonly string[], limit: number): Promise<string[]> {
  const out = new Set<string>();
  const add = (names: readonly string[]) => { for (const n of names) if (out.size < limit) out.add(n); };
  const children = async (dir: string): Promise<string[]> => {
    try { return (await fs.promises.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory() && !SKIP_DIRS.has(e.name)).map(e => e.name); } catch { return []; }
  };
  for (const root of roots) {
    if (out.size >= limit) break;
    const top = path.basename(root);
    const shared = top === 'Application Support' || /AppData/i.test(root) || top === '.config';
    if (shared) {
      for (const c of await children(root)) add(storeNames(path.join(root, c, 'x.jsonl'), roots));
    } else if (top === '.local') {
      for (const sub of ['share', 'state']) for (const c of await children(path.join(root, sub))) add(storeNames(path.join(root, sub, c, 'x.jsonl'), roots));
    } else {
      add(storeNames(path.join(root, 'x.jsonl'), roots));
    }
  }
  return [...out];
}

/** A store's label for the PE: its program's name where its location gives one, else the root it lives under. Not a catalog. */
export function storeLabel(file: string, roots: readonly string[]): string {
  const named = storeNames(file, roots)[0];
  if (named) return named.slice(0, 48);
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

/** A described or set-up program's name, as store names are written. */
const programName = (n: string): string => n.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

/** True when one of a store's names is one of these program names (a program set up on another lane). */
export function storeNamedFor(names: readonly string[], programs: readonly string[]): boolean {
  return names.some(label => programs.some(n => n === label || n.startsWith(label + '-') || n.split('-')[0] === label));
}

/** A record's own time, when it carries one at a conventional key. */
export function recordTime(record: unknown): number | null {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const r = record as Record<string, unknown>;
  // Grok Build's terminal tool times each update to the microsecond beside a whole-second `timestamp`.
  if (typeof r.timestamp_us === 'number' && Number.isFinite(r.timestamp_us)) return Math.floor(r.timestamp_us / 1000);
  // A Grok Build desktop agent host message has no time; its session's own last-write time stands for it.
  if (typeof r.agentHostUpdatedAtMs === 'number' && Number.isFinite(r.agentHostUpdatedAtMs)) return r.agentHostUpdatedAtMs;
  // A Grok Build desktop tool step is written finished at its completion time.
  if (r.toolFormerData && typeof r.toolFormerData === 'object' && typeof r.completedAtMs === 'number' && Number.isFinite(r.completedAtMs)) return r.completedAtMs;
  for (const k of ['timestamp', 'created_at', 'createdAt', 'createTime', 'created', 'time', 'ts']) {
    const v = r[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
    if (typeof v === 'string') { const t = Date.parse(v); if (Number.isFinite(t)) return t; }
  }
  return null;
}

const TAIL_BYTES = 4096;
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
  private readonly context = new Map<string, { model: string | null; cwd: string | null; host: string | null }>();
  private deviceRegisteredAtMs: number | null = null;
  private readonly now: () => number;
  private readonly roots: () => string[];
  private readonly registry: ProgramWitnessRegistry;
  private readonly ledger: () => TurnLedger;
  private readonly sessionContent: SessionContentLedger;
  private readonly listProcesses: ProcessLister;
  /** A file's birth time (0: the filesystem gives none). */
  private readonly birthMs: (st: fs.Stats) => number;
  /** The AI tools whose session files this lane mints from. */
  private readonly aiTools: readonly AiToolIdentity[];
  /** Table stores to read (Grok Build's desktop `state.vscdb`). */
  private readonly tableStores: () => string[];
  /** The desktop agent host's sessions folder (one SQLite file per chat; null: none read). */
  private readonly agentHostDir: string | null;
  /** Per table store: each row read (key to content digest), so an unchanged row read again is skipped. */
  private readonly seenRows = new Map<string, Map<string, string>>();
  /** When the lane saw each watched program running; recorded once per pass. */
  private sightings!: ProgramSightings;
  /** Responses whose records' times the process sightings cannot decide yet, per source, oldest first. */
  private readonly waiting = new Map<string, Pending[]>();
  /** Per source: responses (by first byte) a time check refused, kept until the cursor passes them. */
  private readonly refusedAt = new Map<string, Map<number, LivenessRefusal>>();
  /** Directories holding a recognized store: listed again every pass, so a new session there is found at once. */
  private readonly storeDirs = new Set<string>();
  /** A store first found by the latest discovery holds only records timed after the discovery before it. */
  private firstSightFloor: number | null = null;
  private recordsRead = 0; private responsesSeen = 0; private emitted = 0; private skippedClaimed = 0; private oversizedSkipped = 0; private tableUnreadable = 0;
  private refused: Partial<Record<LivenessRefusal, number>> = {};
  private lastCapture: number | null = null;
  /** When the lane claim was first found unreadable in the current stretch (null: readable). */
  private unreadableSince: number | null = null;
  /** When this lane's state was last saved by an earlier run: a store that run read, with no recorded
   *  modification time (an earlier version), counts appended records only when timed after it. */
  private previousRunAt: number | null = null;

  /** On an agent's machine: the claim that makes this lane or the process lane the one that mints. */
  private readonly agentLane: SessionLaneClaim | null;
  /** Per tool's witness count: the call ids its recognized responses carried (in memory; a restart starts afresh). */
  private readonly knownCalls = new WeakMap<ToolWitnessState, Set<string>>();
  private readonly standDown: () => boolean;
  private readonly activity: SessionActivity | null;
  private readonly recordOnly: boolean;
  /** Whose stores are read: this lane's own, those of the programs on other lanes, or every one. */
  private readonly reads: 'own' | 'other_lanes' | 'all';
  private readonly warn: (msg: string, extra?: Record<string, unknown>) => void;
  /** Session files followed at most. */
  private readonly maxFiles: number;
  /** Listed AI tools with folders that could not be opened, or files beyond `maxFiles`: by the last discovery, and by this pass. */
  private closedFolders = new Set<string>(); private closedNow = new Set<string>();
  /** Whether the home folder can be listed: without it no store is found. */
  private readonly homeOpen: () => boolean;
  /** A record of this pass was read and could not be handed to the recorder. */
  private recordLost = false;
  /** A tool-calling response was recognized while the process lane held the machine: move it at the end of this pass. */
  private moveDue = false;

  constructor(options: { home?: string; roots?: () => string[]; statePath?: string; now?: () => number; registry?: ProgramWitnessRegistry; ledger?: () => TurnLedger; agentLane?: SessionLaneClaim; processes?: ProcessLister; birthMs?: (st: fs.Stats) => number; sightings?: SightingsState; aiTools?: readonly AiToolIdentity[]; tableStores?: () => string[]; agentHostDir?: string | null; sessionContent?: SessionContentLedger; activity?: SessionActivity; recordOnly?: boolean; otherLanes?: boolean; maxFiles?: number; log?: (level: 'warn', msg: string, extra?: Record<string, unknown>) => void } = {}) {
    this.warn = (msg, extra) => (options.log ?? ((l, m, e) => this.observer?.log(l, m, e)))('warn', msg, extra);
    this.activity = options.activity ?? null;
    this.recordOnly = options.recordOnly ?? false;
    this.maxFiles = options.maxFiles ?? MAX_FILES;
    this.reads = !this.recordOnly ? 'own' : options.otherLanes ? 'other_lanes' : 'all';
    const home = options.home ?? os.homedir();
    this.statePath = options.statePath ?? path.join(home, '.provian', 'provider-session-state.json');
    this.sessionContent = options.sessionContent ?? sessionContentLedgerFor(path.join(path.dirname(this.statePath), 'session-content'), home);
    this.now = options.now ?? Date.now;
    this.roots = options.roots ?? (() => defaultSessionRoots(home));
    this.homeOpen = () => { if (options.roots) return true; try { fs.accessSync(home, fs.constants.R_OK); return true; } catch { return false; } };
    this.registry = options.registry ?? new ProgramWitnessRegistry(programWitnessPath(home));
    this.ledger = options.ledger ?? (options.statePath || options.home ? ledgerBeside(this.statePath) : sharedTurnLedger);
    this.agentLane = options.agentLane ?? null;
    this.listProcesses = options.processes ?? defaultProcessLister();
    this.birthMs = options.birthMs ?? (st => fileBirthMs(st));
    this.aiTools = options.aiTools ?? KNOWN_AI_TOOLS;
    this.tableStores = options.tableStores ?? (() => grokBuildDesktopStores(home));
    // Given its own roots (a test, a sandbox), the lane reads no agent host folder it was not given.
    this.agentHostDir = options.agentHostDir ?? (options.roots && !options.home ? null : grokBuildAgentHostSessionsDir(home));
    // The claim cannot be read: read nothing (unknown = block).
    this.standDown = () => this.agentLane?.record() === 'unreadable';
    let loaded: State | null = null;
    try { loaded = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as State; this.previousRunAt = fs.statSync(this.statePath).mtimeMs; } catch { /* first run */ }
    this.state = loaded && typeof loaded.watermark === 'number' ? loaded : { watermark: this.now(), files: {}, pending: {} };
    this.state.sightings = ProgramSightings.restore(this.state.sightings ?? options.sightings);
    this.sightings = new ProgramSightings(this.state.sightings, PROVIDER_SESSION_POLL_MS);
    if (!loaded) this.save();
  }

  async init(observer: ProvianObserver): Promise<void> { this.observer = observer; }
  async start(): Promise<void> { this.queue = Object.values(this.state.pending); await this.rescan(); }
  async stop(): Promise<void> { await this.polling; this.recording(() => this.activity?.flush(true)); this.save(); this.saveHostSeen(); }
  async finalize(): Promise<void> { this.save(); }
  setDeviceRegisteredAtMs(ms: number | null): void { this.deviceRegisteredAtMs = ms; }
  tick(_session: SessionState | null): PluginContribution | null {
    // A claim that becomes unreadable (or readable again) is acted on at once.
    const changed = !this.polling && this.unreadableSince === null && this.standDown() !== (this.state.stoodDown ?? false);
    if (!this.polling && (changed || this.now() - this.lastPoll >= PROVIDER_SESSION_POLL_MS)) void this.rescan();
    return null;
  }
  drainPEs(): PluginPE[] { const out = this.queue; this.queue = []; return out; }
  recordedAgentToolSince(sinceMs: number): boolean {
    return (this.state.recordedAgentToolMs ?? -1) >= sinceMs;
  }
  onCommitted(pe: PluginPE, outcome: PECommitOutcome, replay = false): void {
    if (!pe.idempotencyKey) return;
    if (outcome === 'failed') { this.queue.push(pe); return; }
    if (!replay && outcome === 'submitted' && this.state.pending[pe.idempotencyKey] === pe) {
      const label = pe.metadata?.program;
      const tool = typeof label === 'string' && this.aiTools.find(t => t.stores.includes(label))?.tool;
      const w = tool && this.state.toolWitness?.[tool];
      if (w && pe.actionType === 'agent_tool_orchestration') recorded(w, pe.windowStart);
      if (this.agentLane && pe.actionType === 'agent_tool_orchestration') {
        this.state.recordedAgentToolMs = Math.max(this.state.recordedAgentToolMs ?? 0, pe.windowStart);
      }
    }
    delete this.state.pending[pe.idempotencyKey]; this.save();
  }
  rescan(): Promise<void> {
    return this.polling ??= this.poll().catch(err => {
      this.warn('capture.provider_sessions_pass_failed', { error: err instanceof Error ? err.message : String(err) });
      this.recording(() => this.activity?.passed(this.reads, { kept: false, read: 0, unreadable: 0 }));
    }).finally(() => { this.polling = null; });
  }
  /** The listed AI tool a source's store belongs to (by its label), or null. */
  private toolOf(source: string): ToolWitnessState | null {
    const label = this.state.files[source]?.label ?? (this.state.tables?.[source] ? GROK_BUILD_DESKTOP_LABEL : null);
    if (!label) return null;
    const tool = this.aiTools.find(t => t.stores.includes(label))?.tool;
    if (!tool) return null;
    const all = this.state.toolWitness ??= {};
    return all[tool] ??= { unread: 0, notRunning: 0 };
  }

  /** Listed AI tools whose stores are being written but whose work is not being witnessed. */
  unwitnessedTools(): UnwitnessedTool[] {
    const now = this.now();
    const out: UnwitnessedTool[] = [];
    for (const [tool, w] of Object.entries(this.state.toolWitness ?? {})) {
      if (w.lastReadAt === undefined || now - w.lastReadAt > TOOL_WITNESS_IDLE_MS) continue;
      if (w.unread >= UNREAD_RECORDS_MIN && w.unreadSince !== undefined && w.unreadLastAt !== undefined && w.unreadLastAt - w.unreadSince >= UNREAD_MIN_MS) out.push({ tool, reason: 'records_unread', since_ms: w.unreadSince });
      if (w.notRunningSince !== undefined && ongoing(w, now)) out.push({ tool, reason: 'not_seen_running', since_ms: w.notRunningSince });
    }
    return out.sort((a, b) => a.tool.localeCompare(b.tool) || a.reason.localeCompare(b.reason));
  }

  captureHealth(): { files: number; recordsRead: number; responsesSeen: number; emitted: number; skippedClaimed: number; oversizedSkipped: number; refusedNotLive: Partial<Record<LivenessRefusal, number>>; waitingForProcessTable: number; processTableUnreadable: number; lastCaptureAtMs: number | null } {
    let waiting = 0; for (const w of this.waiting.values()) waiting += w.length;
    const out = { files: this.files.length, recordsRead: this.recordsRead, responsesSeen: this.responsesSeen, emitted: this.emitted, skippedClaimed: this.skippedClaimed, oversizedSkipped: this.oversizedSkipped, refusedNotLive: this.refused, waitingForProcessTable: waiting, processTableUnreadable: this.tableUnreadable, lastCaptureAtMs: this.lastCapture };
    this.recordsRead = 0; this.responsesSeen = 0; this.emitted = 0; this.skippedClaimed = 0; this.oversizedSkipped = 0; this.refused = {}; this.tableUnreadable = 0;
    return out;
  }

  /** A fault in the recorder never stops this lane. Whether there was none. */
  private recording(fn: () => void): boolean {
    try { fn(); return true; } catch (err) { this.warn('recorder.activity_not_kept', { error: err instanceof Error ? err.message : String(err) }); return false; }
  }

  /** Whether the recorder's rows were written too. */
  private save(midPass = false): boolean {
    // Its rows first: the state says how far was read.
    const kept = this.recording(() => this.activity?.flush(false, midPass));
    writeLocal(this.statePath, this.state);
    return kept;
  }

  /** The listed AI tool whose folder `dir` is in, when this reader reads that tool's stores. */
  private toolOfFolder(dir: string, roots: readonly string[], described: readonly string[], otherLane: readonly string[]): string | null {
    const inside = path.join(dir, 'x');
    if (this.reads !== 'all' && this.onOtherLane(inside, inside, roots, described, otherLane) !== (this.reads === 'other_lanes')) return null;
    return aiToolsForStore([this.labelOf(inside, roots)], this.aiTools)[0] ?? null;
  }

  /** Session roots a described program owns are read by the transcript lane, never here. */
  private describedRoots(): string[] { return this.describedPrograms().map(p => p.root); }

  private describedPrograms(): Array<{ root: string; names: string[] }> {
    try {
      return this.registry.programs().filter(p => p.session).map(p => {
        let root = p.session!.root;
        try { root = fs.realpathSync(root); } catch { /* not there yet */ }
        return { root, names: [p.program, ...(p.processNames ?? [])].map(programName) };
      });
    } catch { return []; }
  }

  /** Whether a store is another lane's: its program is set up on one, or it is described for one. */
  private onOtherLane(file: string, real: string, roots: readonly string[], described: readonly string[], otherLane: readonly string[]): boolean {
    return storeNamedFor(storeNames(file, roots), otherLane) || described.some(r => real === r || real.startsWith(r + path.sep));
  }

  /** Whether discovery passes a file over. This lane still lists the stores of a program on the OTel or proxy lane, to keep its place at their end. */
  private notListed(file: string, real: string, roots: readonly string[], described: readonly string[], otherLane: readonly string[]): boolean {
    if (this.reads === 'all') return false;
    if (this.reads === 'other_lanes') return !this.onOtherLane(file, real, roots, described, otherLane);
    return described.some(r => real === r || real.startsWith(r + path.sep));
  }

  /** Where to look: a described store can sit outside the usual places. */
  private rootsToWalk(described: readonly string[]): string[] {
    const roots = this.roots();
    const under = (r: string): boolean => roots.some(x => { let real = x; try { real = fs.realpathSync(x); } catch { /* not there */ } return r === real || r.startsWith(real + path.sep); });
    return this.reads === 'other_lanes' ? [...roots, ...described.filter(r => !under(r))] : roots;
  }

  /** A store's label; for another lane's, one that sits outside its tool's own folder goes by the program it is described for. */
  private labelOf(file: string, roots: readonly string[]): string {
    const label = storeLabel(file, roots);
    if (this.reads !== 'other_lanes' || aiToolsForStore([label], this.aiTools).length) return label;
    let real = file; try { real = fs.realpathSync(file); } catch { /* vanished */ }
    const owner = this.describedPrograms().find(p => real === p.root || real.startsWith(p.root + path.sep));
    return (owner && this.aiTools.find(t => storeNamedFor(t.stores, owner.names))?.stores[0]) ?? label;
  }

  /**
   * `otherLanes`: whether any program is on another lane, reading afresh when which ones changed. This
   * lane read a store until its program left, so what is there then was already counted.
   */
  private otherLanesChanged(described: readonly string[], otherLane: readonly string[]): 'none' | 'same' | 'changed' {
    if (!described.length && !otherLane.length) {
      if (this.state.otherLanes !== undefined) { delete this.state.otherLanes; delete this.state.unreadable; delete this.state.unlistedAt; this.save(); }
      return 'none';
    }
    const now = hash(JSON.stringify([described, otherLane]));
    if (this.state.otherLanes === now) return 'same';
    this.open.clear(); this.readPos.clear(); this.stamps.clear(); this.refusedAt.clear(); this.seenRows.clear(); this.storeDirs.clear();
    this.state.files = {}; this.state.tables = {}; delete this.state.agentHostSeenAt; delete this.state.lastDiscoveryAtMs;
    this.state.watermark = this.now(); this.files = []; this.lastDiscovery = -Infinity;
    this.state.otherLanes = now;
    return 'changed';
  }

  private async discover(): Promise<void> {
    const described = this.describedRoots();
    const roots = this.rootsToWalk(described), otherLane = this.otherLaneNames();
    // Reading other lanes' stores only, a folder that can hold none is not walked.
    const walked = (dir: string): boolean => {
      if (this.reads !== 'other_lanes') return true;
      const names = storeNames(path.join(dir, 'x'), roots);
      if (!names.length || storeNamedFor(names, otherLane)) return true;
      let real = dir; try { real = fs.realpathSync(dir); } catch (err) { if (!cannotOpen(err)) return false; /* closed: walked by its own name, and noted */ }
      return described.some(r => r === real || r.startsWith(real + path.sep) || real.startsWith(r + path.sep));
    };
    const floor = this.now() - PROVIDER_SESSION_MAX_AGE_MS;
    const found: string[] = [];
    const closed = new Set<string>();
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (!walked(dir)) return;
      let noted = false; // that this folder holds something not read
      const notRead = (): void => { noted = true; const tool = this.toolOfFolder(dir, roots, described, otherLane); if (tool) closed.add(tool); };
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (err) { if (cannotOpen(err)) notRead(); return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < MAX_DEPTH && !SKIP_DIRS.has(e.name)) await walk(p, depth + 1);
        } else if (e.isFile() && e.name.endsWith('.jsonl') && !(noted && found.length >= this.maxFiles)) {
          try {
            const st = await fs.promises.stat(p);
            if (st.mtimeMs < floor) continue;
            if (this.notListed(p, fs.realpathSync(p), roots, described, otherLane)) continue;
            // Beyond the most that are followed, the walk goes on only to learn whose files are left out.
            if (found.length < this.maxFiles) found.push(p); else notRead();
          } catch (err) { if (cannotOpen(err)) notRead(); /* else vanished */ }
        }
      }
      await turn();
    };
    const startedAt = this.now();
    for (const root of roots) await walk(root, 0);
    this.files = found;
    this.closedFolders = closed;
    this.lastDiscovery = this.now();
    // A store this discovery finds for the first time was created after the discovery before it.
    this.firstSightFloor = this.state.lastDiscoveryAtMs ?? this.state.watermark;
    this.state.lastDiscoveryAtMs = startedAt;
  }

  /** A new session file in a directory that already holds a recognized store is found on the next pass,
   *  not at the next discovery: the directories are listed again every pass (bounded). */
  private async relistStoreDirs(): Promise<void> {
    if (!this.storeDirs.size) return;
    const known = new Set(this.files);
    const floor = this.now() - PROVIDER_SESSION_MAX_AGE_MS;
    const described = this.describedRoots();
    const roots = this.rootsToWalk(described), otherLane = this.otherLaneNames();
    for (const dir of this.storeDirs) {
      let noted = false; // that this folder holds something not read
      const notRead = (): void => { noted = true; const tool = this.toolOfFolder(dir, roots, described, otherLane); if (tool) this.closedNow.add(tool); };
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (err) { if (cannotOpen(err)) notRead(); continue; }
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
        const p = path.join(dir, e.name);
        if (known.has(p) || (noted && this.files.length >= this.maxFiles)) continue;
        try {
          if (fs.statSync(p).mtimeMs < floor) continue;
          if (this.notListed(p, fs.realpathSync(p), roots, described, otherLane)) continue;
          if (this.files.length < this.maxFiles) { this.files.push(p); known.add(p); } else notRead();
        } catch (err) { if (cannotOpen(err)) notRead(); /* else vanished */ }
      }
    }
  }

  /** One read of the process table this pass: which AI tools are running, and since when the OS says. */
  private observePrograms(): void {
    if (this.recordOnly) return; // only a mint asks whether the tool was running
    let procs: ReturnType<ProcessLister> = null;
    try { procs = this.listProcesses(); } catch { procs = null; }
    if (procs === null) this.tableUnreadable++;
    const seen = procs === null ? null : runningAiTools(procs, this.aiTools);
    // A table the shared reader took a moment ago is recorded at the moment it was read.
    this.sightings.record(Math.min(this.now(), processListReadAt(procs) ?? Infinity), seen?.running ?? null, seen?.starts);
  }

  /** Names of programs set up on the OTel or proxy lane: those lanes witness their stores. */
  private otherLaneNames(): string[] {
    try {
      return this.registry.programs().filter(p => p.lane === 'otel' || p.lane === 'model_proxy')
        .flatMap(p => [p.program, ...(p.processNames ?? [])]).map(programName).filter(Boolean);
    } catch { return []; }
  }

  private async poll(): Promise<void> {
    this.lastPoll = this.now();
    if (this.reads === 'other_lanes' && this.otherLanesChanged(this.describedRoots(), this.otherLaneNames()) === 'none') { this.recording(() => this.activity?.passed(this.reads, null)); return; }
    const down = this.standDown();
    if (down) {
      // The claim cannot be read: nothing here mints. A moment's failure to read it (a busy disk, a
      // file being replaced) only pauses the lane: it reads nothing until the claim reads again, and
      // keeps where it had read to. A claim unreadable for longer stands the lane down.
      this.unreadableSince ??= this.now();
      if (!this.state.stoodDown && this.now() - this.unreadableSince < AGENT_LANE_UNREADABLE_GRACE_MS) return;
      if (!this.state.stoodDown) {
        this.open.clear(); this.waiting.clear(); this.refusedAt.clear(); this.readPos.clear(); this.stamps.clear(); this.state.files = {}; this.state.tables = {}; delete this.state.agentHostSeenAt; delete this.state.toolWitness; this.seenRows.clear(); this.files = [];
        this.state.stoodDown = true; this.save();
      }
      return;
    }
    this.unreadableSince = null;
    if (this.state.stoodDown) {
      // The claim is readable again (or this lane last ran in a version that read nothing while the
      // process lane held the machine): read what is written from now on, nothing from before.
      this.state.stoodDown = false;
      this.state.files = {}; this.state.tables = {}; delete this.state.agentHostSeenAt; delete this.state.toolWitness; this.seenRows.clear(); this.state.watermark = this.now(); this.files = []; this.lastDiscovery = -Infinity;
      delete this.state.lastDiscoveryAtMs;
    }
    delete this.state.cutDiscovery;
    this.closedNow = new Set(); this.recordLost = false;
    let read = 0;
    const unreadable = new Set<string>();
    const couldNot = (label: string, err: unknown): void => {
      const tool = cannotOpen(err) ? aiToolsForStore([label], this.aiTools)[0] : undefined;
      if (tool) unreadable.add(tool);
    };
    // A database store that is there and gave an error was not read, whatever the error was.
    const databaseUnread = (): void => { for (const tool of aiToolsForStore([GROK_BUILD_DESKTOP_LABEL], this.aiTools)) unreadable.add(tool); };
    // A move another lane made (or this lane made before a restart) is applied before anything is read.
    const rec = this.agentLane?.record() ?? null;
    if (rec && rec !== 'unreadable' && rec.cutMs !== null && this.state.cutApplied !== rec.cutMs) this.applyCut(rec.cutMs);
    if (this.now() - this.lastDiscovery >= PROVIDER_SESSION_DISCOVERY_MS) await this.discover();
    else await this.relistStoreDirs();
    // Read every poll, so a program described or set up on another lane leaves this lane at once.
    const described = this.describedRoots();
    const roots = this.rootsToWalk(described);
    this.observePrograms();
    const otherLane = this.otherLaneNames();
    for (const file of this.files) {
      let real = file; try { real = fs.realpathSync(file); } catch { /* vanished */ }
      if (this.reads === 'own' && this.onOtherLane(file, real, roots, described, otherLane)) { this.leaveToOtherLane(file, roots); continue; }
      // One file the lane cannot read never stops the pass.
      try {
        await this.readFile(file, roots);
        const label = this.state.files[hash(file)]?.label;
        if (label && aiToolsForStore([label], this.aiTools).length) read++;
      } catch (err) {
        couldNot(this.labelOf(file, roots), err);
        this.observer?.log('debug', 'capture.provider_sessions_file_unreadable', { error: err instanceof Error ? err.message : String(err) });
      }
      await turn();
    }
    for (const db of this.tableStores()) {
      const source = hash(db + '#cursorDiskKV');
      const elsewhere = storeNamedFor(storeNames(db, roots), otherLane);
      if (this.reads === 'other_lanes' && !elsewhere) continue;
      if (this.reads === 'own' && elsewhere) {
        // Another lane witnesses this program: read here again only from the table's end.
        this.open.delete(source); this.waiting.delete(source); this.seenRows.delete(source); delete this.state.tables?.[source];
        this.forgetTool(GROK_BUILD_DESKTOP_LABEL);
        continue;
      }
      try { await this.readTable(db, source, roots); if (this.state.tables?.[source]) read++; } catch (err) {
        databaseUnread();
        this.observer?.log('debug', 'capture.provider_sessions_table_unreadable', { error: err instanceof Error ? err.message : String(err) });
      }
      await turn();
    }
    const hostElsewhere = storeNamedFor(GROK_BUILD_DESKTOP_NAMES, otherLane);
    const hostSessions = this.agentHostDir === null || (this.reads === 'other_lanes' && !hostElsewhere) ? null
      : grokBuildAgentHostSessions(this.agentHostDir, (err) => { if (this.reads !== 'own' || !hostElsewhere) couldNot(GROK_BUILD_DESKTOP_LABEL, err); });
    if (hostSessions !== null) this.indexAgentHost(hostSessions);
    // With a chat missing from the index no chat's new messages are read.
    if (hostSessions?.length && !this.hostIndexWhole && sqliteAvailability().available && !(this.reads === 'own' && hostElsewhere)) databaseUnread();
    if (hostSessions !== null) this.state.agentHostSeenAt ??= this.now();
    // Was the lane reading the agent host just before this pass? If not, what was written meanwhile is history.
    const prevPass = this.state.agentHostPassAt;
    const live = prevPass !== undefined && this.now() - prevPass <= AGENT_HOST_PASS_GAP_MS ? prevPass : null;
    for (const db of (hostSessions ?? []).slice(0, AGENT_HOST_SESSIONS_MAX)) {
      const source = hash(db + '#agentHost');
      const away = this.reads === 'own' && hostElsewhere;
      // Another lane witnesses this program: each chat is kept at its end, read here again only from there.
      if (away) this.forgetTool(GROK_BUILD_DESKTOP_LABEL);
      try { await this.readAgentHostSession(db, source, away ? 'away' : live === null ? 'gap' : 'live', live); if (!away && this.state.tables?.[source]) read++; } catch (err) {
        if (!away) databaseUnread();
        this.observer?.log('debug', 'capture.provider_sessions_agent_host_unreadable', { error: err instanceof Error ? err.message : String(err) });
      }
      await turn();
    }
    if (hostSessions !== null) {
      this.state.agentHostPassAt = this.now();
      // What this pass indexed counts as seen only now, after it was read.
      for (const ref of this.hostSeenAdd) this.markHostSeen(ref);
      this.hostSeenAdd = [];
      if (this.now() - this.hostSeenSavedAt >= AGENT_HOST_SEEN_SAVE_MS) this.saveHostSeen();
    }
    // Responses whose file has been quiet long enough are complete.
    for (const [source, p] of [...this.open]) if (this.now() - p.lastByteAt >= RESPONSE_SETTLE_MS) this.close(source);
    // Responses the sightings could not decide before: decided now, if they can be.
    for (const [source, list] of [...this.waiting]) {
      this.waiting.delete(source);
      for (const p of list) this.decide(source, p);
      this.advanceCursor(source);
    }
    if (this.moveDue) {
      // The session files were recognized while the process lane held the machine: move it, and set the
      // cut on every store in the same synchronous step, so no byte is on both sides of it.
      this.moveDue = false;
      const moved = this.agentLane?.moveHere() ?? null;
      if (moved && moved.cutMs !== null && this.state.cutApplied !== moved.cutMs) this.applyCut(moved.cutMs);
    }
    this.sessionContent.flush();
    for (const tool of [...this.closedFolders, ...this.closedNow]) unreadable.add(tool);
    if (unreadable.size) this.state.unreadable = [...unreadable].sort(); else delete this.state.unreadable;
    const kept = this.save() && !this.recordLost && this.homeOpen();
    this.recording(() => this.activity?.passed(this.reads, { kept, read, unreadable: unreadable.size }));
  }

  /**
   * The machine moved from the process lane to its session files at `cutMs`. A response open now began
   * before the cut; one that begins (by its own time) at or before the cut is before it, wherever its
   * records fall; a store that cannot be checked now, or one this lane has not yet found, is found again
   * as a store first seen after the cut, so it is read on only from its end unless it was born after the cut.
   */
  private applyCut(cutMs: number): void {
    for (const [source, fsState] of Object.entries(this.state.files)) {
      const file = this.paths.get(source);
      let st: fs.Stats | null = null;
      try { if (file) st = fs.statSync(file); } catch { st = null; }
      // A store that cannot be checked now (replaced, or its path not yet known to this process) is
      // forgotten; the discovery that follows the cut finds it again.
      if (!file || !st || st.dev !== fsState.dev || st.ino !== fsState.ino) { delete this.state.files[source]; this.readPos.delete(source); continue; }
    }
    // A table store is read on from its end, like a store first seen after the cut; an agent host chat
    // created after the cut is read whole.
    this.state.tables = {}; this.seenRows.clear();
    this.state.agentHostSeenAt = cutMs;
    // A response open now began before the cut, wherever its remaining records fall.
    for (const p of this.open.values()) p.preCut = true;
    for (const list of this.waiting.values()) for (const p of list) p.preCut = true;
    this.stamps.clear();
    // Found again at once (this pass discovers).
    this.lastDiscovery = -Infinity;
    // A store first seen after the cut and born after it is read whole; one born before holds history.
    this.state.watermark = Math.max(this.state.watermark, cutMs);
    this.state.cutApplied = cutMs;
    this.save();
  }

  /** Another lane witnesses this store: drop what is open and keep the cursor at its end, so nothing
   *  written meanwhile is read here if the store comes back to this lane. */
  /** A store's tool is witnessed on another lane now: what this lane counted against it no longer says anything. */
  private forgetTool(label: string): void {
    const tool = this.aiTools.find(t => t.stores.includes(label))?.tool;
    if (tool && this.state.toolWitness) delete this.state.toolWitness[tool];
  }

  private leaveToOtherLane(file: string, roots: readonly string[]): void {
    const source = hash(file);
    this.forgetTool(this.state.files[source]?.label ?? storeLabel(file, roots));
    this.open.delete(source); this.waiting.delete(source); this.refusedAt.delete(source); this.readPos.delete(source); this.stamps.delete(source);
    try {
      const st = fs.statSync(file);
      // Every byte up to here is the other lane's.
      this.state.files[source] = { cursor: st.size, readTo: st.size, dev: st.dev, ino: st.ino, tail: this.tailHash(file, st.size), label: storeLabel(file, roots), seenMtimeMs: st.mtimeMs };
    } catch { delete this.state.files[source]; }
  }

  /** Where a restart must read a source again from: the first byte of its open or waiting response, else where this run read to. */
  private cursorFor(source: string, readTo: number): number {
    let c = readTo;
    const open = this.open.get(source); if (open) c = Math.min(c, open.startOrdinal);
    for (const p of this.waiting.get(source) ?? []) c = Math.min(c, p.startOrdinal);
    return c;
  }

  /** The persisted cursor moves to the first byte nothing open or waiting still needs, so a later rewrite
   *  (or restart) knows every byte before it was already read; the time verdicts of responses after it are kept. */
  private advanceCursor(source: string): void {
    const fsState = this.state.files[source]; const read = this.readPos.get(source); const file = this.paths.get(source);
    if (!fsState || read === undefined || !file) return;
    const target = this.cursorFor(source, read);
    if (target > fsState.cursor) { try { fsState.tail = this.tailHash(file, target); fsState.cursor = target; } catch { /* re-read later */ } }
    this.keepRefusedStarts(source, fsState);
  }

  /** The time verdicts a restart needs: of responses starting at or after the cursor. */
  private keepRefusedStarts(source: string, fsState: FileState): void {
    const refused = this.refusedAt.get(source);
    if (refused) for (const start of [...refused.keys()]) if (start < fsState.cursor) refused.delete(start);
    if (refused?.size) fsState.refusedStarts = Object.fromEntries([...refused].map(([k, v]) => [String(k), v]));
    else delete fsState.refusedStarts;
    delete fsState.openRefusal;
  }

  private async readFile(file: string, roots: readonly string[]): Promise<void> {
    const source = hash(file);
    this.paths.set(source, file);
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch (err) { if (cannotOpen(err)) throw err; return; }
    const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    // Nothing changed since this process last read it through: no reopen, no hashing.
    if (this.stamps.get(source) === stamp) return;
    const readAt = this.now();
    let fsState = this.state.files[source];
    let firstSight: { floor: number; belowFloor: LivenessRefusal } | null = null;
    if (!fsState) {
      // A file is read from its start only when it was born after this lane started (a change time
      // moves on any write, so only a birth time proves a file is new); then only records timed at or
      // after its birth count. Where the filesystem gives no birth time, a file written since the lane
      // started counts as born, and only records timed after the discovery before the one that found
      // it count. Every other file is read on from its end.
      const birth = this.birthMs(st);
      const birthKnown = Number.isFinite(birth) && birth > 0;
      const born = birthKnown ? birth >= this.state.watermark : st.mtimeMs >= this.state.watermark;
      fsState = this.state.files[source] = { cursor: born ? 0 : st.size, readTo: born ? 0 : st.size, dev: st.dev, ino: st.ino, tail: '', label: this.labelOf(file, roots), seenMtimeMs: st.mtimeMs };
      if (!born) { fsState.tail = this.tailHash(file, st.size); this.stamps.set(source, stamp); return; }
      if (birthKnown) {
        // Records may predate the file's birth back to when the store's tool process started (a
        // headless run writes its file after its first response), never more than LIVE_WRITE_LAG_MS.
        const from = this.sightings.coveringFrom(aiToolsForStore(storeNames(file, roots), this.aiTools), birth);
        const floor = this.recordOnly ? birth - LIVE_WRITE_LAG_MS : from === null ? birth - LIVE_CLOCK_SKEW_MS : Math.min(birth - LIVE_CLOCK_SKEW_MS, Math.max(birth - LIVE_WRITE_LAG_MS, from));
        firstSight = { floor, belowFloor: 'before_file_birth' };
      } else {
        firstSight = { floor: Math.max(this.state.watermark, this.firstSightFloor ?? this.state.watermark) - LIVE_CLOCK_SKEW_MS, belowFloor: 'before_first_sight' };
      }
    }
    const readTo0 = fsState.readTo ?? fsState.cursor;
    if (st.dev !== fsState.dev || st.ino !== fsState.ino || st.size < readTo0 || (fsState.cursor > 0 && this.tailHash(file, fsState.cursor) !== fsState.tail)) {
      // Only carry an exact, complete prefix across rotation. A matching
      // tail alone cannot prove a position in a different file. Otherwise
      // the replacement is history and observation resumes at its new end.
      const intact = readTo0 > 0 && readTo0 === fsState.cursor && readTo0 <= TAIL_BYTES &&
        readTo0 <= st.size && this.tailHash(file, readTo0) === fsState.tail;
      // A cursor-only upgrade on the very same file retains the old
      // boundary and normal time checks. Never carry it to another file.
      const cursorOnly = fsState.readTo === undefined && fsState.seenMtimeMs === undefined &&
        fsState.tail === '' && st.dev === fsState.dev && st.ino === fsState.ino && st.size >= readTo0;
      const at = intact || cursorOnly ? readTo0 : st.size;
      Object.assign(fsState, { cursor: at, readTo: at, dev: st.dev, ino: st.ino, tail: this.tailHash(file, at) });
      delete fsState.refusedStarts; delete fsState.openRefusal;
      this.open.delete(source); this.waiting.delete(source); this.refusedAt.delete(source); this.readPos.delete(source);
    }
    const from = Math.max(fsState.cursor, this.readPos.get(source) ?? 0);
    const prevMtime = fsState.seenMtimeMs ?? this.previousRunAt ?? undefined;
    if (st.size <= from) { fsState.seenMtimeMs = st.mtimeMs; this.stamps.set(source, stamp); return; }
    const window: ReadWindow = {
      // Bytes before `readTo` read again here were read before a restart: the open response they hold keeps its verdict.
      rereadEnd: this.readPos.has(source) ? 0 : (fsState.readTo ?? fsState.cursor),
      refusedStarts: fsState.refusedStarts ?? {},
      floor: firstSight ? firstSight.floor : (prevMtime ?? Number.NaN) - LIVE_WRITE_LAG_MS,
      upper: readAt + LIVE_CLOCK_SKEW_MS,
      belowFloor: firstSight ? firstSight.belowFloor : 'backdated',
      fixedRefusal: firstSight || prevMtime !== undefined ? null : 'no_previous_read',
    };
    // A restart re-reading responses another build judged (no per-response verdicts kept): judged again as new bytes.
    if (window.rereadEnd > from && fsState.refusedStarts === undefined && fsState.openRefusal !== undefined && fsState.openRefusal !== null) window.refusedStarts = { [String(from)]: fsState.openRefusal };
    const fd = fs.openSync(file, 'r');
    try {
      let position = from; let carry = Buffer.alloc(0); let carryStart = from;
      // A read that begins inside a line (an oversized line skipped before) skips to that line's end.
      let skipping = from > 0 && this.byteAt(fd, from - 1) !== 10;
      while (position < st.size) {
        const chunk = Buffer.alloc(Math.min(READ_SLICE, st.size - position));
        const n = fs.readSync(fd, chunk, 0, chunk.length, position);
        if (!n) break;
        let buf = chunk.subarray(0, n); let bufStart = position;
        position += n;
        if (skipping) {
          const nl = buf.indexOf(10);
          if (nl < 0) { carryStart = position; await turn(); continue; }
          buf = buf.subarray(nl + 1); bufStart += nl + 1; skipping = false; carry = Buffer.alloc(0); carryStart = bufStart;
        }
        carry = carry.length ? Buffer.concat([carry, buf]) : buf;
        let nl: number;
        while ((nl = carry.indexOf(10)) >= 0) {
          const line = carry.subarray(0, nl); const lineStart = carryStart; carryStart += nl + 1; carry = carry.subarray(nl + 1);
          const text = line.toString('utf8');
          let record: unknown = null;
          try { record = JSON.parse(text); } catch { /* not a record */ }
          this.consume(source, record, text, lineStart, window);
        }
        if (carry.length > PROVIDER_SESSION_MAX_RECORD_BYTES) {
          // One line larger than any session record: skipped to its end, never held in memory.
          this.oversizedSkipped++;
          const tool = carryStart >= window.rereadEnd ? this.toolOf(source) : null;
          if (tool) {
            const recent = tool.skippedAt !== undefined && this.now() - tool.skippedAt <= TOOL_WITNESS_IDLE_MS;
            tool.skipped = (recent ? tool.skipped ?? 0 : 0) + 1; tool.skippedAt = this.now();
          }
          carryStart += carry.length; carry = Buffer.alloc(0); skipping = true;
        }
        await turn();
      }
      // The cursor never passes the start of a response still being written, so a restart re-reads it.
      const open = this.open.get(source);
      const readTo = skipping ? position : carryStart;
      if (readTo > from && open) open.lastByteAt = this.now();
      this.readPos.set(source, readTo);
      fsState.cursor = this.cursorFor(source, readTo);
      fsState.readTo = Math.max(fsState.readTo ?? 0, readTo);
      this.keepRefusedStarts(source, fsState);
      fsState.seenMtimeMs = st.mtimeMs;
      fsState.tail = this.tailHash(file, fsState.cursor);
      // A same-size rewrite inside one clock tick would not move the stamp: only a settled file is skipped.
      if (this.now() - Math.max(st.mtimeMs, st.ctimeMs) >= 2_000 || Date.now() - Math.max(st.mtimeMs, st.ctimeMs) >= 2_000) this.stamps.set(source, stamp);
    } finally { fs.closeSync(fd); }
  }

  /**
   * Read the rows a table store gained since the last pass. First seen, it is read on from its last
   * row (everything before is history). A row the program replaces gets the table's next row id, so
   * every row from the one read to (inclusive: replacing the last row may keep its id) is read, and a
   * row whose key and content were already read is skipped. A record counts only when timed between
   * the previous read (less the write lag) and now.
   */
  private async readTable(db: string, source: string, roots: readonly string[]): Promise<void> {
    let st: fs.Stats;
    try { st = fs.statSync(db); fs.accessSync(db, fs.constants.R_OK); } catch (err) { if (cannotOpen(err)) throw err; return; }
    if (!databaseReadable(st, db)) return;
    let wal = '';
    try { const w = fs.statSync(db + '-wal'); wal = `${w.size}:${w.mtimeMs}`; } catch { /* no write-ahead log */ }
    const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${wal}`;
    if (this.stamps.get(source) === stamp) return;
    this.paths.set(source, db);
    const readAt = this.now();
    const tables = this.state.tables ??= {};
    const prior = tables[source];
    const rowText = (v: string | Uint8Array | null): string => typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : '';
    if (!prior) {
      const last = withReadOnlyDb(db, h => h.prepare('SELECT rowid AS r, key AS k, value AS v FROM cursorDiskKV ORDER BY rowid DESC LIMIT 1').all()) as Array<{ r: number | bigint; k: string; v: string | Uint8Array | null }>;
      const row = last[0];
      const end = row ? Number(row.r) : 0;
      tables[source] = { rowid: end, floor: end, seenAt: readAt, readAt, label: GROK_BUILD_DESKTOP_LABEL, ...(row ? { lastKey: row.k, lastDigest: hash(rowText(row.v)) } : {}) };
      this.stamps.set(source, stamp);
      return;
    }
    let floor = prior.floor ?? prior.rowid;
    const { rows, top } = withReadOnlyDb(db, h => {
      const top = Number((h.prepare('SELECT max(rowid) AS m FROM cursorDiskKV').all() as Array<{ m: number | bigint | null }>)[0]?.m ?? 0);
      // The table's last rows were deleted (a chat removed): a new row takes the next id after what is
      // left, below where this lane read to. Read back from below the new end, never into the rows the
      // table held when the lane first saw it; a row read before is skipped by its content, refused by
      // its time or by the once-only ledger. When even those were deleted, every row left is history.
      if (top < floor) floor = top;
      const from = top < prior.rowid ? Math.max(floor + 1, top - TABLE_STORE_LOOKBACK_ROWS) : prior.rowid;
      const rows = h.prepare(
        "SELECT rowid AS r, key AS k, value AS v FROM cursorDiskKV WHERE rowid >= ? AND key LIKE 'bubbleId:%' ORDER BY rowid LIMIT ?",
      ).all(from, TABLE_STORE_ROWS_PER_PASS) as Array<{ r: number | bigint; k: string; v: string | Uint8Array | null }>;
      return { rows, top };
    });
    // A record counts when timed after the previous read (less the write lag), and never before the
    // lane first saw the table: a row the app replaces later keeps its step's own time, so a step
    // finished before first sight stays history however its row moves.
    const seenAt = prior.seenAt ?? prior.readAt;
    const lagFloor = prior.readAt - LIVE_WRITE_LAG_MS;
    const window: ReadWindow = {
      rereadEnd: 0, refusedStarts: {}, floor: Math.max(lagFloor, seenAt), upper: readAt + LIVE_CLOCK_SKEW_MS,
      belowFloor: seenAt > lagFloor ? 'before_first_sight' : 'backdated', fixedRefusal: null,
    };
    let seen = this.seenRows.get(source);
    if (!seen) this.seenRows.set(source, seen = new Map());
    let to = Math.min(prior.rowid, top); let lastKey = prior.lastKey; let lastDigest = prior.lastDigest; let consumed = false;
    for (const row of rows) {
      const rowid = Number(row.r);
      const text = rowText(row.v);
      const digest = hash(text);
      const already = rowid === prior.rowid && row.k === prior.lastKey && digest === prior.lastDigest;
      if (rowid >= to) { to = rowid; lastKey = row.k; lastDigest = digest; }
      if (already || !text) continue;
      if (seen.get(row.k) === digest) continue;
      seen.delete(row.k); seen.set(row.k, digest);
      if (seen.size > TABLE_SEEN_ROWS) seen.delete(seen.keys().next().value as string);
      let record: unknown = null;
      try { record = JSON.parse(text); } catch { continue; }
      this.consume(source, record, text, rowid, window, row.k);
      consumed = true;
    }
    const open = this.open.get(source);
    if (consumed && open) open.lastByteAt = this.now();
    // A restart reads again from the first row of a response still open or waiting (as a file's cursor
    // stays at the start of one), so none is lost; rows of minted responses read again mint nothing.
    const at = this.cursorFor(source, to);
    const held = this.open.has(source) || (this.waiting.get(source)?.length ?? 0) > 0;
    tables[source] = held || at < to
      ? { rowid: at, floor, seenAt, readAt, label: prior.label }
      : { rowid: to, floor, seenAt, readAt, label: prior.label, ...(lastKey !== undefined && lastDigest !== undefined ? { lastKey, lastDigest } : {}) };
    // A pass that read every row written so far leaves the table as read until it changes again.
    if (rows.length < TABLE_STORE_ROWS_PER_PASS) this.stamps.set(source, stamp);
  }

  /** The blobs each agent host chat's messages name, as of its last change (by file stamp). */
  private readonly hostRefs = new Map<string, { stamp: string; refs: Map<string, number> }>();
  /** Whether the index holds every chat (false: too many to index, or one could not be read). */
  private hostIndexWhole = false;

  private static fileStamp(db: string): string | null {
    try {
      const st = fs.statSync(db);
      let wal = '';
      try { const w = fs.statSync(db + '-wal'); wal = `${w.size}:${w.mtimeMs}`; } catch { /* no write-ahead log */ }
      return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${wal}`;
    } catch { return null; }
  }

  /** Blobs indexed this pass, marked seen once the pass has read. */
  private hostSeenAdd: string[] = [];
  /** Every blob indexed on an earlier pass, kept for good (null: not loaded yet). */
  private hostSeen: SeenBlobs | null = null;
  private hostSeenSavedAt = -Infinity;
  /** Messages passed over as copies (kept for diagnosis). */
  private hostCopies = 0;
  private hostSeenSet(): SeenBlobs {
    if (!this.hostSeen) {
      try { this.hostSeen = new SeenBlobs(path.dirname(this.statePath)); } catch { this.hostSeen = new SeenBlobs(null); }
    }
    return this.hostSeen;
  }
  private hostSeenHas(ref: string): boolean { return this.hostSeenSet().has(ref); }
  private markHostSeen(ref: string): void { this.hostSeenSet().add(ref); }
  private saveHostSeen(): void {
    if (!this.hostSeen?.dirty) return;
    try { this.hostSeen.save(); this.hostSeenSavedAt = this.now(); } catch (err) {
      this.observer?.log('debug', 'capture.provider_sessions_agent_host_seen_unsaved', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Index the blobs every agent host chat names, reading again only chats changed since. */
  private indexAgentHost(dbs: readonly string[]): void {
    let whole = dbs.length <= AGENT_HOST_INDEX_MAX && sqliteAvailability().available;
    const listed = new Set(dbs.slice(0, AGENT_HOST_INDEX_MAX));
    for (const db of [...this.hostRefs.keys()]) if (!listed.has(db)) this.hostRefs.delete(db);
    for (const db of listed) {
      const stamp = ProviderSessionPlugin.fileStamp(db);
      if (stamp === null) { this.hostRefs.delete(db); continue; }
      if (this.hostRefs.get(db)?.stamp === stamp) continue;
      try {
        const refs = new Map<string, number>();
        const rows = withReadOnlyDb(db, h => h.prepare("SELECT value AS v FROM cursorDiskKV WHERE key LIKE 'agentHost:prompt:%'").all() as Array<{ v: string | Uint8Array | null }>);
        for (const r of rows) {
          const ref = r.v instanceof Uint8Array && r.v.length === 32 ? Buffer.from(r.v).toString('hex')
            : typeof r.v === 'string' && /^[0-9a-f]{64}$/i.test(r.v) ? r.v.toLowerCase() : null;
          if (ref) refs.set(ref, (refs.get(ref) ?? 0) + 1);
        }
        this.hostRefs.set(db, { stamp, refs });
        for (const ref of refs.keys()) this.hostSeenAdd.push(ref);
      } catch { this.hostRefs.delete(db); whole = false; }
    }
    this.hostIndexWhole = whole;
  }

  /**
   * Whether a message's blob was named before: by any chat indexed on an earlier pass (kept for good in
   * `SeenBlobs`, so a chat copied and its original deleted is still known), or by another chat as indexed now. A model's
   * new response names a blob of its own (its call ids are its own); one named before is a copy (a
   * message re-appended, a chat duplicated), never new work. (With the index not whole nothing new is
   * read at all: see `moved`.) A copy within one chat in one pass is one response to the turn ledger.
   */
  private copiedMessage(ref: string, db: string): boolean {
    if (this.hostSeenHas(ref)) return true;
    for (const [other, e] of this.hostRefs) if (other !== db && e.refs.has(ref)) return true;
    return false;
  }

  /**
   * One desktop agent host chat, counted by its own message numbers (`agentHost:prompt:<n>`, each naming
   * the content-addressed blob of one message): each message numbered past the last one read, read only
   * while the lane is reading live, at the chat's time then. Found already there when the lane first saw the folder,
   * imported, or created unseen, a chat is read on only from its end. After a pass that was not live
   * (`mode` 'gap'), what was written meanwhile is never read; a response read live but not yet done with
   * is read again after a restart (only the messages that still name the blobs read, at the time and
   * with the verdict they had when read) and closes once quiet, with nothing more from the gap. While
   * another lane witnesses the program (`mode` 'away'), each chat is kept at its end.
   */
  private async readAgentHostSession(db: string, source: string, mode: 'live' | 'gap' | 'away', livePrevPass: number | null): Promise<void> {
    let st: fs.Stats;
    try { st = fs.statSync(db); fs.accessSync(db, fs.constants.R_OK); } catch (err) { if (cannotOpen(err)) throw err; return; }
    if (!databaseReadable(st, db)) return;
    let wal = '';
    try { const w = fs.statSync(db + '-wal'); wal = `${w.size}:${w.mtimeMs}`; } catch { /* no write-ahead log */ }
    const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${wal}`;
    const tables = this.state.tables ??= {};
    let prior = tables[source];
    if (this.stamps.get(source) === stamp && mode !== 'gap' && prior) return;
    this.paths.set(source, db);
    const readAt = this.now();
    type H = Parameters<Parameters<typeof withReadOnlyDb>[1]>[0];
    const rowText = (v: string | Uint8Array | null): string => typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : '';
    const item = (h: H, key: string): Record<string, unknown> | null => {
      const v = (h.prepare('SELECT value AS v FROM ItemTable WHERE key = ?').all(key) as Array<{ v: string | Uint8Array | null }>)[0]?.v ?? null;
      try { const o = JSON.parse(rowText(v)) as unknown; return o && typeof o === 'object' && !Array.isArray(o) ? o as Record<string, unknown> : null; } catch { return null; }
    };
    // Every message row, by its number (the key's own: `agentHost:prompt:` is 17 characters), naming its blob.
    const prompts = (h: H): Array<{ n: number; key: string; ref: string | null }> =>
      (h.prepare("SELECT CAST(substr(key, 18) AS INTEGER) AS n, key AS k, value AS v FROM cursorDiskKV WHERE key LIKE 'agentHost:prompt:%' ORDER BY n").all() as Array<{ n: number | bigint; k: string; v: string | Uint8Array | null }>)
        .map(r => ({
          n: Number(r.n), key: r.k,
          ref: r.v instanceof Uint8Array && r.v.length === 32 ? Buffer.from(r.v).toString('hex')
            : typeof r.v === 'string' && /^[0-9a-f]{64}$/i.test(r.v) ? r.v.toLowerCase() : null,
        }));
    const topOf = (rows: Array<{ n: number }>): number => rows.length ? rows[rows.length - 1].n : -1;
    const prefixOf = (rows: Array<{ n: number; ref: string | null }>, below: number): string =>
      hash(rows.filter(r => r.n < below).map(r => `${r.n}:${r.ref ?? ''}`).join('\n'));
    const msNum = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
    const atEnd = (rows: Array<{ n: number; ref: string | null }>, label: string, seenAt: number): void => {
      const top = topOf(rows);
      tables[source] = { rowid: top, readTo: top, next: top + 1, readAt, label, seenAt, prefix: prefixOf(rows, top + 1) };
      this.refusedAt.delete(source);
      this.stamps.set(source, stamp);
    };
    if (mode === 'away') {
      // Another lane witnesses it: nothing read here is kept, and the chat is held at its end.
      this.open.delete(source); this.waiting.delete(source); this.seenRows.delete(source);
      atEnd(withReadOnlyDb(db, prompts), prior?.label ?? GROK_BUILD_DESKTOP_LABEL, prior?.seenAt ?? readAt);
      return;
    }
    if (!prior) {
      const head = withReadOnlyDb(db, h => ({ rows: prompts(h), manifest: item(h, 'agentHost:sessionManifest') }));
      const createdAt = msNum(head.manifest?.createdAtMs);
      const seenFolder = this.state.agentHostSeenAt;
      // Read whole only a chat the agent host itself began (not one it imported), after the lane first saw
      // the folder, while the lane was reading (created since its previous pass, that pass recent).
      const createdLive = createdAt !== null && seenFolder !== undefined && createdAt > seenFolder
        && head.manifest?.origin === 'host-native'
        && mode === 'live' && livePrevPass !== null && createdAt >= livePrevPass - LIVE_WRITE_LAG_MS;
      if (!createdLive) {
        // There before the lane saw the folder, imported, created unseen, or its creation unknown: history.
        atEnd(head.rows, GROK_BUILD_DESKTOP_LABEL, readAt);
        return;
      }
      // Created since: read whole, its records timed no earlier than its creation.
      prior = tables[source] = { rowid: -1, readTo: -1, next: 0, seenAt: createdAt!, readAt: createdAt!, label: GROK_BUILD_DESKTOP_LABEL, prefix: prefixOf([], 0) };
    }
    const done = prior.rowid;
    const readTo = Math.max(prior.readTo ?? done, done);
    const next = Math.max(prior.next ?? readTo + 1, readTo + 1);
    const live = mode === 'live';
    let seen = this.seenRows.get(source);
    if (!seen) this.seenRows.set(source, seen = new Map());
    const snap = withReadOnlyDb(db, h => {
      const rows = prompts(h);
      // Everything below `next` as it was: only then is what follows it new (a state with no digest: unknown).
      // With the index of every chat's messages not whole, a copy could not be told apart: as if moved.
      const moved = prior!.prefix === undefined || prefixOf(rows, next) !== prior!.prefix || !this.hostIndexWhole;
      // Read again: a message of a response not yet done with, after a restart, still naming the blob it
      // named when read. New: read live, one numbered from `next` on. Anything else is done with, or was
      // written while the lane was not reading; a number below `next` the app writes again (an edit, a
      // renumbering) may hold older work moved there, so it is never read.
      const picks: Array<{ n: number; key: string; ref: string; again: boolean }> = [];
      // A copy is passed over for good: read later (its original gone) it would look new.
      const copies: number[] = [];
      for (const r of rows) {
        if (r.ref === null) continue;
        const known = seen!.get(r.key);
        if (known === undefined && r.n > done && r.n <= readTo) { if (prior!.held?.[String(r.n)] === r.ref) picks.push({ ...r, ref: r.ref, again: true }); continue; }
        if (live && !moved && r.n >= next && known !== r.ref) {
          if (this.copiedMessage(r.ref, db)) copies.push(r.n); else picks.push({ ...r, ref: r.ref, again: false });
        }
      }
      const blob = h.prepare('SELECT value AS v FROM cursorDiskKV WHERE key = ?');
      const messages = picks.slice(0, TABLE_STORE_ROWS_PER_PASS).map(m => ({ ...m, text: rowText((blob.all('agentKv:blob:' + m.ref) as Array<{ v: string | Uint8Array | null }>)[0]?.v ?? null) }));
      // Copies up to where this pass's reading stops (all of them unless it read its most).
      const stop = picks.length > TABLE_STORE_ROWS_PER_PASS ? picks[TABLE_STORE_ROWS_PER_PASS].n : Infinity;
      const passed = copies.filter(n => n < stop).reduce((a, n) => Math.max(a, n), -1);
      return { rows, moved, passed, copies: copies.filter(n => n < stop).length, top: topOf(rows), messages, more: picks.length > TABLE_STORE_ROWS_PER_PASS, updatedAt: msNum(item(h, 'agentHost:listingProjection')?.updatedAtMs) };
    });
    if (snap.copies) {
      this.hostCopies += snap.copies;
      this.observer?.log('debug', 'capture.provider_sessions_agent_host_copies_passed', { count: snap.copies, total: this.hostCopies, seen: this.hostSeenSet().size });
    }
    const seenAt = prior.seenAt ?? prior.readAt;
    const lagFloor = prior.readAt - LIVE_WRITE_LAG_MS;
    const fresh: ReadWindow = {
      rereadEnd: 0, refusedStarts: {}, floor: Math.max(lagFloor, seenAt), upper: readAt + LIVE_CLOCK_SKEW_MS,
      belowFloor: seenAt > lagFloor ? 'before_first_sight' : 'backdated', fixedRefusal: null,
    };
    // Read again after a restart: each keeps the time verdict it had when first read.
    const again: ReadWindow = { ...fresh, rereadEnd: Number.MAX_SAFE_INTEGER, refusedStarts: prior.refusedStarts ?? {} };
    if (prior.refusedStarts) {
      let m = this.refusedAt.get(source); if (!m) this.refusedAt.set(source, m = new Map());
      for (const [k, v] of Object.entries(prior.refusedStarts)) if (!m.has(Number(k))) m.set(Number(k), v);
    }
    let to = readTo; let consumed = false; let readNew = false;
    for (const m of snap.messages) {
      seen.delete(m.key); seen.set(m.key, m.ref);
      if (seen.size > TABLE_SEEN_ROWS) seen.delete(seen.keys().next().value as string);
      if (m.n > to) to = m.n;
      if (!m.again) readNew = true;
      let message: unknown = null;
      try { message = JSON.parse(m.text); } catch { continue; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) continue;
      // No time of its own: the chat's time when it was read stands for it (none read: it has no time, and
      // is refused). A message read again after a restart carries the time it was first read at.
      const time = m.again ? prior.readToAt ?? null : snap.updatedAt;
      const record = time === null ? message : { ...(message as Record<string, unknown>), agentHostUpdatedAtMs: time };
      this.consume(source, record, m.text, m.n, m.again ? again : fresh);
      consumed = true;
    }
    const open = this.open.get(source);
    if (consumed && open) open.lastByteAt = this.now();
    // Done with everything read, but a response still open or waiting (read again from its first message).
    const nowDone = Math.min(this.cursorFor(source, to + 1) - 1, to);
    const held: Record<string, string> = {};
    for (const r of snap.rows) if (r.n > nowDone && r.n <= to && r.ref !== null && seen.get(r.key) === r.ref) held[String(r.n)] = r.ref;
    const refused = this.refusedAt.get(source);
    if (refused) for (const start of [...refused.keys()]) if (start <= nowDone) refused.delete(start);
    const readToAt = readNew ? snap.updatedAt ?? undefined : prior.readToAt;
    // Not read live, or the chat changed below `next`: everything there now is passed over.
    const nextNow = live && !snap.moved ? Math.max(next, to + 1, snap.passed + 1) : Math.max(next, to + 1, snap.top + 1);
    tables[source] = {
      rowid: nowDone, readTo: to, next: nextNow, prefix: prefixOf(snap.rows, nextNow),
      seenAt, readAt, label: prior.label,
      ...(readToAt !== undefined ? { readToAt } : {}),
      ...(Object.keys(held).length ? { held } : {}),
      ...(refused?.size ? { refusedStarts: Object.fromEntries([...refused].map(([k, v]) => [String(k), v])) } : {}),
    };
    if (!snap.more) this.stamps.set(source, stamp);
  }

  private byteAt(fd: number, at: number): number {
    const b = Buffer.alloc(1);
    return fs.readSync(fd, b, 0, 1, at) === 1 ? b[0] : -1;
  }

  private tailHash(file: string, upTo: number): string {
    if (upTo <= 0) return '';
    const len = Math.min(TAIL_BYTES, upTo); const b = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    try { if (fs.readSync(fd, b, 0, len, upTo - len) !== len) throw Error('Session changed during read'); } finally { fs.closeSync(fd); }
    return hash(b.toString('base64'));
  }

  /** Whether one response record's own time shows it written live (null: it does). A record read again
   *  after a restart was checked when first read: its response keeps that verdict (`refusedStarts`). The
   *  program-running check is made on the whole response, from the sightings (`decide`). */
  private liveness(own: number | null, lineStart: number, window: ReadWindow): LivenessRefusal | null {
    if (own === null) return 'no_own_time';
    if (lineStart < window.rereadEnd) return null;
    if (window.fixedRefusal) return window.fixedRefusal;
    if (!(own >= window.floor)) return window.belowFloor;
    if (own > window.upper) return 'postdated';
    return null;
  }

  /** One record: extend, close or open the source's response. `lineStart` is the record's byte offset. */
  private consume(source: string, record: unknown, text: string, lineStart: number, window: ReadWindow, bubbleKey?: string): void {
    if (record === null) return;
    this.recordsRead++;
    const ctx = this.context.get(source) ?? { model: null, cwd: null, host: null };
    const reading = readProviderRecord(record);
    if (this.activity) this.recordActivity(this.activity, source, record, reading, lineStart, window, bubbleKey);
    const tw = this.toolOf(source);
    if (tw) {
      tw.lastReadAt = this.now();
      const known = this.knownCalls.get(tw) ?? new Set<string>();
      if (reading.kind === 'response' && reading.response.calls.length) {
        tw.unread = 0; delete tw.unreadSince; delete tw.unreadLastAt;
        for (const c of reading.response.calls) if (c.id) known.add(c.id);
        while (known.size > KNOWN_CALLS_MAX) known.delete(known.values().next().value as string);
        this.knownCalls.set(tw, known);
      } else if (unreadCallRecord(record, text, reading, known)) { tw.unread++; tw.unreadSince ??= this.now(); tw.unreadLastAt = this.now(); }
    }
    const open = this.open.get(source);
    if (reading.kind === 'other') {
      if (reading.model) ctx.model = reading.model;
      if (reading.cwd) ctx.cwd = reading.cwd;
      if (reading.host) ctx.host = reading.host;
      this.context.set(source, ctx);
      // A tool's output, reasoning or a message after a response saved item by item: that response has ended.
      if (reading.boundary && open?.item && open.calls.length) this.close(source);
      return;
    }
    if (reading.kind === 'usage') {
      if (open && open.input === null && open.output === null) { open.input = reading.inputTokens; open.output = reading.outputTokens; }
      return;
    }
    const r: RecognizedResponse = reading.response;
    if (reading.cwd) ctx.cwd = reading.cwd;
    if (reading.host) ctx.host = reading.host;
    if (r.model) ctx.model = r.model;
    this.context.set(source, ctx);
    const own = recordTime(record);
    const refusal = this.liveness(own, lineStart, window);
    const at = Math.min(own ?? this.now(), this.now());
    const continues = open && open.format === r.format && (r.responseId ? open.responseId === r.responseId : r.item && open.item && open.responseId === null);
    if (open && !continues) this.close(source);
    const cur = continues ? open! : this.openResponse(source, r, at, lineStart, ctx.host);
    this.responsesSeen += continues ? 0 : 1;
    if (!continues && lineStart < window.rereadEnd) cur.refusal = window.refusedStarts[String(lineStart)] ?? null;
    if (refusal && !cur.refusal) {
      cur.refusal = refusal;
      let m = this.refusedAt.get(source); if (!m) this.refusedAt.set(source, m = new Map());
      m.set(cur.startOrdinal, refusal);
    }
    if (own !== null) cur.times.push(own);
    if (this.paths.get(source)) { const d = path.dirname(this.paths.get(source)!); if (this.storeDirs.size < 200 || this.storeDirs.has(d)) this.storeDirs.add(d); }
    cur.content.update(text).update('\n');
    // What the session read, for its session-content verdict (whether or not this response mints).
    const file = this.paths.get(source);
    if (file && r.calls.length && !this.recordOnly) {
      const witness = this.observer?.observerDeviceWitness() ?? null;
      this.sessionContent.record(sessionIdsForFile(file), r.calls.map(c => ({ name: c.name, origins: toolInputOriginDrafts(c.name, c.input).map(d => stampWitness(d, witness)) })));
    }
    for (const c of r.calls) {
      if (c.id && cur.calls.some(x => x.id === c.id)) continue;
      cur.calls.push(c);
    }
    cur.end = Math.max(cur.end, at);
    cur.model = r.model ?? cur.model ?? ctx.model;
    cur.cwd = cur.cwd ?? ctx.cwd;
    // A store that saves each block of a response repeats its usage; the latest is the response's own.
    if (r.inputTokens !== null) cur.input = r.inputTokens;
    if (r.outputTokens !== null) cur.output = Math.max(cur.output ?? 0, r.outputTokens);
    if (!r.item && !r.responseId) this.close(source); // a whole response with no id is complete as read
  }

  private openResponse(source: string, r: RecognizedResponse, at: number, startOrdinal: number, host: string | null): Pending {
    const fsState = this.state.files[source];
    const p: Pending = {
      format: r.format, provider: r.provider, responseId: r.responseId, label: fsState?.label ?? (this.state.tables?.[source] ? GROK_BUILD_DESKTOP_LABEL : 'session-store'), item: r.item,
      start: at, end: at, startOrdinal, calls: [], model: null, input: null, output: null, cwd: null, host, lastByteAt: this.now(),
      content: createHash('sha256').update(r.provider + '\0' + r.format + '\0'), refusal: null, times: [],
    };
    this.open.set(source, p);
    return p;
  }

  private close(source: string): void {
    const p = this.open.get(source);
    this.open.delete(source);
    // Table records are counted by chat at read time. Their shared mint source is never a chat.
    if (p && this.activity && !p.refusal && !this.state.tables?.[source]) {
      const kept = this.recording(() => this.activity?.response(source, {
        provider: p.provider, responseId: p.responseId, item: p.item, start: p.start, end: p.end, model: p.model,
        input: p.input, output: p.output, cwd: p.cwd, digest: p.content.copy().digest('hex'), position: p.startOrdinal,
      }));
      if (!kept) this.recordLost = true;
    }
    if (p && !this.recordOnly) this.decide(source, p);
    this.advanceCursor(source);
  }

  /** The recorder keeps a record under the same time checks a mint does. */
  private recordActivity(activity: SessionActivity, source: string, record: unknown, reading: RecordReading, lineStart: number, window: ReadWindow, bubbleKey?: string): void {
    const own = recordTime(record);
    const again = lineStart < window.rereadEnd;
    const label = this.state.files[source]?.label ?? (this.state.tables?.[source] ? GROK_BUILD_DESKTOP_LABEL : '');
    const live = (time: number) => this.liveness(time, lineStart, window) === null;
    if (reading.kind === 'response' && !again && own !== null && live(own) && !aiToolsForStore([label], this.aiTools).length) this.state.unlistedAt = this.now();
    const db = this.state.tables?.[source] && this.paths.get(source);
    if (db) {
      if (!again && !this.recording(() => activity.desktop({
        db, bubbleKey, record, reading, own, settleMs: RESPONSE_SETTLE_MS,
        live,
      }))) this.recordLost = true;
      return;
    }
    if (own === null || !live(own)) return;
    const kept = this.recording(() => activity.record({
      source, file: this.paths.get(source), position: lineStart, label,
      record, at: own, again,
      cwd: reading.kind === 'usage' ? null : reading.cwd, model: reading.kind === 'response' ? reading.response.model : reading.kind === 'other' ? reading.model : null,
      calls: reading.kind === 'response' ? reading.response.calls : [],
    }));
    if (!kept) this.recordLost = true;
  }

  private notLive(p: Pending, reason: LivenessRefusal): void {
    // Read, never minted: not shown to have been written live by the store's program on this machine.
    this.refused[reason] = (this.refused[reason] ?? 0) + 1;
    this.observer?.log('debug', 'capture.provider_sessions_not_live', { reason, format: p.format });
  }

  /** A complete response: refused, minted, or (when the sightings cannot decide it yet) kept waiting. */
  private decide(source: string, p: Pending): void {
    if (!p.calls.length) return;
    if (p.refusal) { this.notLive(p, p.refusal); return; }
    // A table store (the desktop app's) goes by its program's label, wherever its file sits.
    const tableLabel = this.state.tables?.[source]?.label;
    const names = tableLabel ? [tableLabel] : storeNames(this.paths.get(source) ?? '', this.roots());
    if (!names.length) { this.notLive(p, 'no_program_name'); return; }
    // Only a known AI tool's store, and only while a process of that tool ran.
    const programs = aiToolsForStore(names, this.aiTools);
    if (!programs.length) {
      const seen = this.now();
      const store = hash(names[0]);
      const recent = (this.state.candidates ?? []).filter(x => x.store !== store && seen-x.seen < 86400000);
      this.state.candidates = [{store,seen}, ...recent.slice(0,63)];
      this.notLive(p, 'not_an_ai_tool_store');
      return;
    }
    const verdict = sightingsVerdict(this.sightings, programs, p.times);
    if (verdict === 'hold') {
      // Not decidable yet (the process table has not been read since, or could not be): decided on a later
      // pass; the cursor stays before it, so a restart reads it again.
      const list = this.waiting.get(source) ?? []; list.push(p); this.waiting.set(source, list);
      return;
    }
    if (verdict !== 'live') {
      const tw = NOT_RUNNING_REFUSALS.has(verdict) ? this.toolOf(source) : null;
      if (tw && p.end >= Math.max(this.state.watermark, this.deviceRegisteredAtMs ?? 0)) {
        const ids = p.calls.map(c => c.id).filter(Boolean).sort();
        const ref = p.responseId ?? (ids.length ? JSON.stringify(ids) : p.content.copy().digest('hex'));
        miss(tw, this.now(), hash(JSON.stringify([p.provider, ref])));
      }
      this.notLive(p, verdict);
      return;
    }
    const floor = Math.max(this.state.watermark, this.deviceRegisteredAtMs ?? 0);
    if (p.end < floor) return;
    if (this.agentLane) {
      // On an agent's machine only the lane holding the claim mints.
      const rec = this.agentLane.record();
      if (rec === 'unreadable') return;
      const own = this.agentLane.isAgentStore(storeNames(this.paths.get(source) ?? '', this.roots()));
      if (rec === null) {
        // Nothing holds the machine. With a launcher recorded, the process lane competes for it: only the
        // agent's own store takes it for the session files. With none, there is no process lane to compete
        // with, and a live recognized store takes it.
        let launcher = true;
        try { launcher = this.agentLane.hasLauncher?.() ?? true; } catch { launcher = true; }
        if ((launcher && !own) || !this.agentLane.claim()) return;
      } else if (rec.lane === 'process') {
        // Held by the process lane: this response is not minted here. One in the agent's own store is the
        // agent's session files recognized: the machine moves to them at the end of this pass, and this
        // response is at the cut.
        if (own) this.moveDue = true;
        return;
      } else if (rec.cutMs !== null && (this.state.cutApplied !== rec.cutMs || p.preCut || p.start <= rec.cutMs)) {
        // After a move, only a response that began after the cut, read once the cut was applied.
        return;
      }
    }
    if (p.start < floor) p.start = p.end;
    // Its identity: its response id, else a digest of its own records (the same response in a copy or
    // under another name is the same response).
    const key = p.responseId ? `rs:${p.provider}:${p.responseId}` : `sc:${p.content.digest('hex')}`;
    const callIds = p.calls.map(c => c.id).filter((id): id is string => !!id);
    const witness = this.observer.observerDeviceWitness();
    const scope = witness?.identity ? hash(JSON.stringify(['session', witness.identity, source, p.format])) : null;
    if (this.ledger().reconcileResponse(p.provider, p.responseId, callIds, p.calls.length, scope)) {
      this.skippedClaimed++;
      return;
    }
    const claimKeys = responseClaimKeys(p.provider, p.responseId, callIds);
    if (!claimKeys.length) claimKeys.push(`f:${hash(key)}`);
    const turnId = computeTurnId(callIds, 'ps:' + hash(key)).slice(0, TURN_ID_MAX_CHARS);
    const markers = turnLineageMarkers(p.calls, p.cwd);
    let project: string | null = null;
    this.recording(() => { project = this.activity?.projectOf(source, p.cwd) ?? null; });
    if (!this.ledger().claim(claimKeys, { turn_id: turnId, at: p.end, provider: p.provider, ...markers, ...(p.host ? { host: p.host } : {}) }, p.calls.length, scope)) { this.skippedClaimed++; return; }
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
      identityDecided: true, idempotencyKey, ...(project ? { projectRefs: [project] } : {}),
    };
    this.state.pending[idempotencyKey] = pe; this.queue.push(pe); this.save(true);
    this.ledger().settle(turnId);
    this.emitted++; this.lastCapture = this.now();
  }
}
