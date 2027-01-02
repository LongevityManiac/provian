/**
 * Turns the session records the observer already reads into activity rows.
 *
 * This is where content stops. A record's text is looked at only to tell a person's message from one a
 * program wrote, and a tool's output only for its exit code. What leaves here is a time, counts, a
 * tool, a model, the project's random ref and hashes.
 *
 * Who wrote a message is known for two tools, whose records say so:
 *   - Claude Code: a `user` record of a session a person opened (`entrypoint`), that is not a tool's
 *     result, a sub-agent's prompt, a summary or a note Claude Code wrote itself;
 *   - Codex: its own user-message event, in a session a person opened (`session_meta.source`).
 * For any other tool, or a session a program started, it is not known and nothing is guessed.
 */
import fs from 'fs';
import path from 'path';
import { aiToolsForStore } from '../observer/ai-tools';
import { modelIdOrNull } from '../observer/model-usage';
import { DIRECTED_WINDOW_MS, rowId, type ActivityLedger, type NewRow } from './activity-ledger';
import { GrokActivity, type DesktopRecord } from './grok-activity';
import { SeenCalls } from './calls';
import { codexOwnFrom, codexUsageBefore, runningTotal } from './codex-file';
import { modelLabel, toolLabel } from './labels';
import type { ProjectStore } from './projects';

/** One act of an agent, as a company console may see it. */
export interface ActionRow {
  readonly at_ms: number;
  /** The kind of act, by the tool's name. */
  readonly type: 'command' | 'read' | 'edit' | 'web' | 'mcp' | 'agent' | 'other';
  /** The tool the agent called, as the agent names it. */
  readonly tool: string;
  readonly result: 'ok' | 'error' | 'unknown';
  /** The AI tool that acted. */
  readonly agent: string;
}

/** A complete model response, as the session lane read it. */
export interface SessionResponse {
  readonly provider: string;
  readonly responseId: string | null;
  /** Saved call by call, with no id of its own. */
  readonly item: boolean;
  readonly start: number;
  readonly end: number;
  readonly model: string | null;
  readonly input: number | null;
  readonly output: number | null;
  readonly cwd: string | null;
  /** A digest of its records. */
  readonly digest: string;
  /** Where in the file it starts. */
  readonly position: number;
}

/** A session record, with where it was read. */
export interface SessionRecord {
  readonly source: string;
  readonly file: string | undefined;
  /** Where in the file it starts. */
  readonly position: number;
  /** The store's name (`claude`, `codex`, …). */
  readonly label: string;
  readonly record: unknown;
  readonly at: number;
  readonly cwd: string | null;
  readonly model: string | null;
  /** The tool calls it makes. */
  readonly calls: readonly { readonly id: string | null; readonly name: string }[];
  /** Read before a restart too: it only says which session this is. */
  readonly again: boolean;
  /** A reader starting at byte zero already has the header and the end of a copied prefix. */
  readonly history?: { meta: unknown; ownFrom: number; usage: { byId: boolean; total: string | null } };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

/** The names tools go by here, where the store's name is not the tool's. */
const TOOL_NAMES: Readonly<Record<string, string>> = { claude: 'claude-code', grok: 'grok-build' };
/** What a listed AI tool is called in the record and in every report. */
export function toolNameOf(id: string): string { return TOOL_NAMES[id] ?? id; }
/** A reader passes every few seconds. After a longer silence than this, recording is taken to have stopped. */
const PASS_GAP_MS = 5 * 60_000;
/** Where a person types to Claude Code. A session with another `entrypoint` was started by a program. */
const CLAUDE_PERSON_ENTRYPOINTS: ReadonlySet<string> = new Set(['cli', 'claude-desktop', 'claude-vscode']);
const CODEX_PERSON_SOURCES: ReadonlySet<string> = new Set(['cli', 'vscode']);
/** Notes Claude Code writes into a session as if the user had. */
const CLAUDE_WRITTEN = /^\s*<(?:local-command-|bash-stdout|bash-stderr|task-notification|system-reminder)|^\[Request interrupted/;
const HEAD_BYTES = 256 * 1024;
const ROWS_HELD_MAX = 20_000;
const PENDING_CALLS_MAX = 2_000;
/** A call with no result this long after it was made is reported as unknown. */
const RESULT_WAIT_MS = 60 * 60_000;

interface Source {
  tool: string;
  session: string;
  cwd: string | null;
  model: string | null;
  /** Whether this session's records say what a person wrote. */
  person: boolean;
  /** Codex: how it writes a response's usage, once known: by the response's id, or as a running total (and the last one). */
  usage: { byId: boolean; total: string | null } | null;
  /** Codex: a forked session's id, until where its own records start is known. */
  fork: string | null;
  /** Where the session's own records start: before it is a copy of another's. */
  ownFrom: number;
  /** How far the file was looked at for that. */
  looked: number;
  /** Claude: input tokens the provider wrote to or read from its cache, per response. */
  cached: Map<string, number>;
  /** Claude: the last message Claude Code wrote in place of a response (an error), which no model made. */
  placeholder: string | null;
}
/** A tool call waiting for its result. */
interface PendingCall { readonly at: number; readonly type: ActionRow['type']; readonly tool: string; readonly agent: string }

/** What a person's message is told by, for Claude Code (null: the record is not a message). */
function claudeMessage(r: Obj): 'person' | 'program' | null {
  if (r.type !== 'user' || !isObj(r.message)) return null;
  const c = r.message.content;
  if (Array.isArray(c) && c.some((b) => isObj(b) && b.type === 'tool_result')) return null;
  if (r.isSidechain === true || r.isMeta === true || r.isCompactSummary === true) return 'program';
  if (isObj(r.origin) && typeof r.origin.kind === 'string' && r.origin.kind !== 'human') return 'program';
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (isObj(b) && typeof b.text === 'string' ? b.text : '')).join('') : '';
  return CLAUDE_WRITTEN.test(text) ? 'program' : 'person';
}

function codexMessage(r: Obj): boolean {
  if (r.type !== 'event_msg' || !isObj(r.payload)) return false;
  const p = r.payload;
  return p.type === 'user_message' || (p.type === 'item_completed' && isObj(p.item) && p.item.type === 'UserMessage');
}

const ACTION_TYPES: ReadonlyArray<readonly [RegExp, ActionRow['type']]> = [
  [/__|^mcp_/i, 'mcp'],
  [/^(bash|bashoutput|killshell|shell|powershell|exec|exec_command|local_shell|write_stdin|terminal|execute_command|run_(terminal_cmd|terminal_command|terminal_command_v2|shell_command|command))$/i, 'command'],
  [/^(read|glob|grep|ls|read_file|read_many_files|list_dir|list_directory|grep_search|search_files|view_image)$/i, 'read'],
  [/^(edit|multiedit|write|notebookedit|apply_patch|write_file|edit_file|search_replace|replace)$/i, 'edit'],
  [/^(webfetch|websearch|web_search|web_fetch)$/i, 'web'],
  [/^(task|agent|spawn_agent)$/i, 'agent'],
];
export function actionTypeOf(tool: string): ActionRow['type'] {
  return ACTION_TYPES.find(([re]) => re.test(tool))?.[1] ?? 'other';
}

/** The results of tool calls a record holds: each call's id, and whether it worked where the record says. */
export function toolResultsOf(record: unknown): Array<{ id: string; result: ActionRow['result'] }> {
  if (!isObj(record)) return [];
  if (isObj(record.message) && Array.isArray(record.message.content)) {
    return record.message.content.filter(isObj).filter((b) => b.type === 'tool_result' && str(b.tool_use_id))
      .map((b) => ({ id: b.tool_use_id as string, result: b.is_error === true ? 'error' : 'ok' }));
  }
  const p = record.payload;
  if (isObj(p) && typeof p.type === 'string' && /_call_output$/.test(p.type) && str(p.call_id)) {
    const head = (typeof p.output === 'string' ? p.output : JSON.stringify(p.output) ?? '').slice(0, 2_000);
    const code = /(?:exited with code|exit code:?|exit_code\\?":)\s*(-?\d+)/i.exec(head)?.[1];
    return [{ id: p.call_id as string, result: code === undefined ? 'unknown' : code === '0' ? 'ok' : 'error' }];
  }
  const u = isObj(record.params) && isObj(record.params.update) ? record.params.update : null;
  if (u && u.sessionUpdate === 'tool_call_update' && str(u.toolCallId) && (u.status === 'completed' || u.status === 'failed')) {
    return [{ id: u.toolCallId as string, result: u.status === 'completed' ? 'ok' : 'error' }];
  }
  return [];
}

/** The tool a call names. Where Grok Build's record gives only a title made of the call's content, there is no name. */
function calledTool(record: Obj, name: string): string {
  const u = isObj(record.params) && isObj(record.params.update) ? record.params.update : null;
  if (u?.sessionUpdate !== 'tool_call') return name;
  const tool = isObj(u._meta) && isObj(u._meta['x.ai/tool']) ? u._meta['x.ai/tool'].name : null;
  return str(tool) ?? '';
}

/** How one pass over AI tools' stores went. */
export interface ReaderPass {
  /** What it read, and how far, was written down. */
  readonly kept: boolean;
  /** Session files of known AI tools it could read, and known AI tools with files or folders it could not. */
  readonly read: number; readonly unreadable: number;
}

export class SessionActivity {
  private readonly sources = new Map<string, Source | null>();
  /** When a person last wrote in each session (by its hash), latest last. */
  private wrote: Map<string, number[]> | null = null;
  private readonly pending = new Map<string, PendingCall>();
  private rows: NewRow[] = [];
  private readonly grok = new GrokActivity();
  private actions: ActionRow[] = [];
  private seenCalls: SeenCalls | null = null;
  /** How each session reader's latest pass went, and when. */
  private readonly readers = new Map<string, ReaderPass & { readonly at: number }>();
  /** The unbroken stretch in which every reader could read and keep what it read. */
  private stretch: { since: number; last: number } | null = null;

  constructor(private readonly deps: {
    readonly ledger: Pick<ActivityLedger, 'dir' | 'append' | 'recentMessages'>;
    readonly projects: Pick<ProjectStore, 'match'>;
    /** Whether the recorder is set up here. Until it is, nothing is kept. */
    readonly enabled: () => boolean;
    /** Whether any app may see actions. Until one may, no action is kept. */
    readonly wantsActions?: () => boolean;
    /** Takes the actions. False: it holds them, and could not write them down yet. */
    readonly onActions?: (rows: readonly ActionRow[]) => unknown;
    readonly now?: () => number;
  }) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private sourceOf(r: SessionRecord): Source | null {
    const known = this.sources.get(r.source);
    if (known !== undefined) return known;
    const id = aiToolsForStore([r.label])[0];
    let made: Source | null = null;
    if (id) {
      made = { tool: toolNameOf(id), session: r.source, cwd: null, model: null, person: false, usage: null, fork: null, ownFrom: 0, looked: 0, cached: new Map(), placeholder: null };
      if (id === 'codex') {
        const meta = r.history ? r.history.meta : r.file ? firstRecord(r.file) : null;
        const p = isObj(meta) && meta.type === 'session_meta' && isObj(meta.payload) ? meta.payload : {};
        made.session = str(p.session_id) ?? str(p.id) ?? r.source;
        made.cwd = str(p.cwd);
        made.person = typeof p.source === 'string' && CODEX_PERSON_SOURCES.has(p.source);
        if (r.history) { made.ownFrom = r.history.ownFrom; made.usage = r.history.usage; }
        else if (r.file && str(p.id) && (str(p.forked_from_id) || typeof p.subagent_history_start_ordinal === 'number')) { made.fork = p.id as string; made.ownFrom = Infinity; }
      }
      // Grok Build's terminal tool keeps a session under its folder's encoded path.
      if (id === 'grok' && r.file) {
        try { const dir = decodeURIComponent(path.basename(path.dirname(path.dirname(r.file)))); if (path.isAbsolute(dir)) made.cwd = dir; } catch { /* not an encoded path */ }
      }
    }
    if (this.sources.size > 5_000) this.sources.clear();
    this.sources.set(r.source, made);
    return made;
  }

  /** Whether this part of a forked session's file is the copy of the session it came from, counted there already. */
  private copied(src: Source, file: string | undefined, position: number): boolean {
    if (src.fork && file && position >= src.looked) {
      try { src.looked = fs.statSync(file).size; } catch { return true; }
      const from = codexOwnFrom(file, src.fork);
      if (from !== null) { src.ownFrom = from; src.fork = null; }
    }
    return position < src.ownFrom;
  }

  /** One record, live and read for the first time. */
  record(r: SessionRecord): void {
    if (!this.deps.enabled() || !isObj(r.record)) return;
    const src = this.sourceOf(r);
    if (!src) return;
    if (r.cwd) src.cwd = r.cwd;
    if (r.model) src.model = r.model;
    if (this.copied(src, r.file, r.position)) return;
    const rec = r.record;
    let wrote = false;
    if (src.tool === 'claude-code') {
      const id = str(rec.sessionId); if (id) src.session = id;
      if (typeof rec.entrypoint === 'string') src.person = CLAUDE_PERSON_ENTRYPOINTS.has(rec.entrypoint);
      wrote = src.person && claudeMessage(rec) === 'person';
      const m = rec.message;
      if (isObj(m) && m.model === '<synthetic>') src.placeholder = str(m.id);
      if (isObj(m) && str(m.id) && isObj(m.usage)) {
        src.cached.set(m.id as string, count(m.usage.cache_creation_input_tokens) + count(m.usage.cache_read_input_tokens));
        if (src.cached.size > 32) src.cached.delete(src.cached.keys().next().value as string);
      }
    } else if (src.tool === 'codex') {
      wrote = src.person && codexMessage(rec);
      if (!r.again) this.codexUsage(src, rec, r);
    }
    if (r.again) return;
    if (wrote) {
      const row: NewRow = { k: 'h', id: str(rec.uuid) ? rowId('h', rec.uuid as string) : rowId('h', src.session, r.at), at: r.at, ...this.where(src) };
      this.rows.push(row);
      this.noteMessage(row.s, r.at);
    }
    if (this.pending.size) for (const { id, result } of toolResultsOf(rec)) this.settle(id, result);
    this.calls(src.tool, rec, r.at, r.calls);
  }

  /** The desktop app's chat identity and folder never enter the provider source map. */
  desktop(input: DesktopRecord): void {
    if (!this.deps.enabled()) return;
    this.grok.record(input, this.now(), (at, calls) => this.calls('grok-build', {}, at, calls));
  }

  private calls(agent: string, rec: Obj, at: number, calls: SessionRecord['calls']): void {
    if (calls.length && this.deps.wantsActions?.()) for (const c of calls) {
      // A session that was forked holds its parent's calls again.
      if (c.id && !(this.seenCalls ??= new SeenCalls(path.dirname(this.deps.ledger.dir))).add(c.id)) continue;
      const name = calledTool(rec, c.name);
      const call: PendingCall = { at, type: actionTypeOf(name), tool: toolLabel(name), agent };
      if (c.id) this.pending.set(c.id, call); else this.act(call, 'unknown');
    }
  }

  private noteMessage(session: string, at: number): void {
    const wrote = this.wrote ??= this.restoreMessages();
    const times = [...(wrote.get(session) ?? []), at].slice(-16);
    wrote.delete(session); wrote.set(session, times);
    if (wrote.size > 1_000) wrote.delete(wrote.keys().next().value as string);
  }

  /** After a restart: what the ledger's last rows say about who wrote when. */
  private restoreMessages(): Map<string, number[]> {
    const out = new Map<string, number[]>();
    for (const { s, at } of this.deps.ledger.recentMessages()) out.set(s, [...(out.get(s) ?? []), at].slice(-16));
    return out;
  }

  /** Codex writes each response's usage after it: one such record is one model response. */
  private codexUsage(src: Source, rec: Obj, { at, file, position }: SessionRecord): void {
    const p = isObj(rec.payload) ? rec.payload : null;
    const byId = rec.type === 'token_usage_record' && p !== null && str(p.response_id) !== null;
    if (!p || !(byId || (rec.type === 'event_msg' && p.type === 'token_count' && isObj(p.info)))) return;
    const how = src.usage ??= file ? codexUsageBefore(file, position) : { byId: false, total: null };
    let usage: unknown, name: string;
    if (byId) {
      how.byId = true; usage = p.usage; name = p.response_id as string;
    } else {
      const total = runningTotal(rec), again = total !== null && total === how.total;
      how.total = total ?? how.total;
      // Written again, unchanged, whenever a rate limit moves: the running total names the response.
      if (how.byId || again) return;
      usage = (p.info as Obj).last_token_usage; name = total ?? JSON.stringify([at, usage]);
    }
    if (!isObj(usage)) return;
    const model = modelIdOrNull(p.model) ?? src.model;
    this.rows.push({
      k: 'r', id: rowId('r', src.session, name), at, ...this.where(src), ...this.directed(src, at),
      ...(model ? { m: modelLabel(model) } : {}), i: count(usage.input_tokens), o: count(usage.output_tokens),
    });
  }

  /** A complete response. */
  response(source: string, p: SessionResponse): void {
    const src = this.sources.get(source);
    if (!src || !this.deps.enabled() || (p.responseId !== null && p.responseId === src.placeholder) || p.position < src.ownFrom) return;
    if (p.cwd) src.cwd = p.cwd;
    // Codex's responses are counted by their usage records: this is only a moment of its session.
    const step = src.tool === 'codex';
    const model = modelIdOrNull(p.model);
    const input = p.input === null ? null : p.input + (p.responseId ? src.cached.get(p.responseId) ?? 0 : 0);
    this.rows.push({
      k: step ? 'e' : 'r',
      id: p.responseId ? rowId('r', p.provider, p.responseId) : rowId('d', p.digest),
      at: p.start, ...(p.end > p.start ? { e: p.end } : {}), ...this.where(src), ...this.directed(src, p.start),
      ...(model ? { m: modelLabel(model) } : {}), ...(!step && input !== null ? { i: input } : {}), ...(!step && p.output !== null ? { o: p.output } : {}),
    });
  }

  private settle(id: string, result: ActionRow['result']): void {
    const call = this.pending.get(id);
    if (call && this.pending.delete(id)) this.act(call, result);
  }

  private act(call: PendingCall, result: ActionRow['result']): void {
    this.actions.push({ at_ms: call.at, type: call.type, tool: call.tool, result, agent: call.agent });
  }

  /** The project a session's work belongs to now. */
  projectOf(source: string, cwd: string | null): string | null {
    return this.deps.enabled() ? this.deps.projects.match(cwd ?? this.sources.get(source)?.cwd ?? null) : null;
  }

  private where(src: Source): { s: string; t: string; p?: string } {
    const p = this.deps.projects.match(src.cwd);
    return { s: rowId('s', src.session), t: src.tool, ...(p ? { p } : {}) };
  }

  private directed(src: Source, at: number): { d?: 0 | 1 } {
    if (!src.person) return {};
    this.wrote ??= this.restoreMessages();
    return { d: (this.wrote.get(rowId('s', src.session)) ?? []).some((t) => t <= at && at - t <= DIRECTED_WINDOW_MS) ? 1 : 0 };
  }

  /** Write what was read, or throw. Called before the reader saves its place, so a crash repeats rows (which are recognized) and never loses them. */
  flush(all = false, midPass = false): void {
    // A pass can save many individual acts. Consult the two chat indexes together once at its end.
    if (!midPass) this.grok.flush(this.rows, this.deps.projects, this.now(), all);
    // Rows that could not be written are kept for the next try.
    if (this.rows.length > ROWS_HELD_MAX) this.rows = this.rows.slice(-ROWS_HELD_MAX);
    if (this.rows.length) { this.deps.ledger.append(this.rows); this.rows = []; }
    const oldest = this.now() - RESULT_WAIT_MS;
    for (const [id, call] of this.pending) if (all || call.at < oldest || this.pending.size > PENDING_CALLS_MAX) this.settle(id, 'unknown');
    this.seenCalls?.save();
    const held = this.deps.onActions?.(this.actions) === false;
    this.actions = [];
    if (held) throw new Error('actions could not be written down; they are held and tried again');
  }

  /** A session reader finished a pass. Null: it has no sessions to read, and says nothing about recording. */
  passed(reader: string, pass: ReaderPass | null): void {
    const at = this.now();
    if (pass) this.readers.set(reader, { ...pass, at }); else this.readers.delete(reader);
    let on = false;
    try { on = this.deps.enabled(); } catch { return; /* the recorder's folder can't be written: nothing is kept */ }
    if (!on) { this.readers.clear(); this.stretch = null; return; }
    // The reader of other lanes' programs leaves every other session alone: by itself it says nothing of them.
    if (!this.readers.has('own') && !this.readers.has('all')) return;
    const all = [...this.readers.values()];
    const read = all.reduce((n, r) => n + r.read, 0), unreadable = all.reduce((n, r) => n + r.unreadable, 0);
    if (!all.length || !all.every((r) => r.kept) || (unreadable > 0 && read === 0)) return;
    const last = Math.min(...all.map((r) => r.at));
    this.stretch = { since: this.stretch && Math.abs(at - this.stretch.last) <= PASS_GAP_MS ? this.stretch.since : at, last };
  }

  /** Whether sessions are being read and kept now, and since when without a break. */
  recording(): { on: boolean; since_ms: number | null } {
    const on = this.stretch !== null && Math.abs(this.now() - this.stretch.last) <= PASS_GAP_MS;
    return { on, since_ms: on ? this.stretch!.since : null };
  }
}

/** The first record of a session file, which says how the session was opened. */
function firstRecord(file: string): unknown {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const b = Buffer.alloc(HEAD_BYTES);
      const n = fs.readSync(fd, b, 0, b.length, 0);
      const nl = b.subarray(0, n).indexOf(10);
      return nl < 0 ? null : JSON.parse(b.toString('utf8', 0, nl)) as unknown;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}
