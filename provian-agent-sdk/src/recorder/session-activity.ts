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
}

/** A session record, with where it was read. */
export interface SessionRecord {
  readonly source: string;
  readonly file: string | undefined;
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
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

/** The names tools go by here, where the store's name is not the tool's. */
const TOOL_NAMES: Readonly<Record<string, string>> = { claude: 'claude-code', grok: 'grok-build' };
const TOOL_CALL_NAME = /^[A-Za-z0-9_.:/-]{1,80}$/;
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
  /** Codex: whether it names each response's usage by id. */
  usageById: boolean;
  /** Claude: input tokens the provider wrote to or read from its cache, per response. */
  cached: Map<string, number>;
  /** Claude: the last message Claude Code wrote in place of a response (an error), which no model made. */
  placeholder: string | null;
}
/** A tool call waiting for its result. */
interface PendingCall { readonly at: number; readonly tool: string; readonly agent: string }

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
  [/^mcp__/, 'mcp'],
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

export class SessionActivity {
  private readonly sources = new Map<string, Source | null>();
  /** When a person last wrote in each session (by its hash), latest last. */
  private wrote: Map<string, number[]> | null = null;
  private readonly pending = new Map<string, PendingCall>();
  private rows: NewRow[] = [];
  private actions: ActionRow[] = [];

  constructor(private readonly deps: {
    readonly ledger: ActivityLedger;
    readonly projects: ProjectStore;
    /** Whether the recorder is set up here. Until it is, nothing is kept. */
    readonly enabled: () => boolean;
    /** Whether any app may see actions. Until one may, no action is kept. */
    readonly wantsActions?: () => boolean;
    readonly onActions?: (rows: readonly ActionRow[]) => void;
    readonly now?: () => number;
  }) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private sourceOf(r: SessionRecord): Source | null {
    const known = this.sources.get(r.source);
    if (known !== undefined) return known;
    const id = aiToolsForStore([r.label])[0];
    let made: Source | null = null;
    if (id) {
      made = { tool: TOOL_NAMES[id] ?? id, session: r.source, cwd: null, model: null, person: false, usageById: false, cached: new Map(), placeholder: null };
      if (id === 'codex') {
        const meta = r.file ? firstRecord(r.file) : null;
        const p = isObj(meta) && meta.type === 'session_meta' && isObj(meta.payload) ? meta.payload : {};
        made.session = str(p.session_id) ?? str(p.id) ?? r.source;
        made.cwd = str(p.cwd);
        made.person = typeof p.source === 'string' && CODEX_PERSON_SOURCES.has(p.source);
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

  /** One record, live and read for the first time. */
  record(r: SessionRecord): void {
    if (!this.deps.enabled() || !isObj(r.record)) return;
    const src = this.sourceOf(r);
    if (!src) return;
    if (r.cwd) src.cwd = r.cwd;
    if (r.model) src.model = r.model;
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
      if (!r.again) this.codexUsage(src, rec, r.at);
    }
    if (r.again) return;
    if (wrote) {
      const row: NewRow = { k: 'h', id: rowId('h', src.session, r.at), at: r.at, ...this.where(src) };
      this.rows.push(row);
      this.noteMessage(row.s, r.at);
    }
    if (this.pending.size) for (const { id, result } of toolResultsOf(rec)) this.settle(id, result);
    if (r.calls.length && this.deps.wantsActions?.()) for (const c of r.calls) {
      const call: PendingCall = { at: r.at, tool: TOOL_CALL_NAME.test(c.name) ? c.name : 'other', agent: src.tool };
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
  private codexUsage(src: Source, rec: Obj, at: number): void {
    const p = isObj(rec.payload) ? rec.payload : null;
    if (!p) return;
    let usage: unknown, name: string;
    if (rec.type === 'token_usage_record' && str(p.response_id)) {
      src.usageById = true; usage = p.usage; name = p.response_id as string;
    } else if (rec.type === 'event_msg' && p.type === 'token_count' && isObj(p.info) && !src.usageById) {
      // Written again, unchanged, whenever a rate limit moves: the running total names the response.
      usage = p.info.last_token_usage; name = JSON.stringify(p.info.total_token_usage ?? [at, usage]);
    } else return;
    if (!isObj(usage)) return;
    this.rows.push({
      k: 'r', id: rowId('r', src.session, name), at, ...this.where(src), ...this.directed(src, at),
      ...(src.model ? { m: src.model } : {}), i: count(usage.input_tokens), o: count(usage.output_tokens),
    });
  }

  /** A complete response. */
  response(source: string, p: SessionResponse): void {
    const src = this.sources.get(source);
    if (!src || !this.deps.enabled() || (p.responseId !== null && p.responseId === src.placeholder)) return;
    if (p.cwd) src.cwd = p.cwd;
    // Codex's responses are counted by their usage records: this is only a moment of its session.
    const step = src.tool === 'codex';
    const model = modelIdOrNull(p.model)?.slice(0, 80);
    const input = p.input === null ? null : p.input + (p.responseId ? src.cached.get(p.responseId) ?? 0 : 0);
    this.rows.push({
      k: step ? 'e' : 'r',
      id: p.responseId ? rowId('r', p.provider, p.responseId) : rowId('d', p.digest),
      at: p.start, ...(p.end > p.start ? { e: p.end } : {}), ...this.where(src), ...this.directed(src, p.start),
      ...(model ? { m: model } : {}), ...(!step && input !== null ? { i: input } : {}), ...(!step && p.output !== null ? { o: p.output } : {}),
    });
  }

  private settle(id: string, result: ActionRow['result']): void {
    const call = this.pending.get(id);
    if (call && this.pending.delete(id)) this.act(call, result);
  }

  private act(call: PendingCall, result: ActionRow['result']): void {
    this.actions.push({ at_ms: call.at, type: actionTypeOf(call.tool), tool: call.tool, result, agent: call.agent });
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

  /** Write what was read. Called before the reader saves its place, so a crash repeats rows (which are recognized) and never loses them. */
  flush(all = false): void {
    // Rows that could not be written are kept for the next try.
    if (this.rows.length > ROWS_HELD_MAX) this.rows = this.rows.slice(-ROWS_HELD_MAX);
    if (this.rows.length) { this.deps.ledger.append(this.rows); this.rows = []; }
    const oldest = this.now() - RESULT_WAIT_MS;
    for (const [id, call] of this.pending) if (all || call.at < oldest || this.pending.size > PENDING_CALLS_MAX) this.settle(id, 'unknown');
    if (this.actions.length) { const actions = this.actions; this.actions = []; this.deps.onActions?.(actions); }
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
