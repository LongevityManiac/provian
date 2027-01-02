/**
 * provider-formats — recognize a model response in a session-store record by the AI providers' own
 * wire formats, with no per-program description or catalog.
 *
 * Many coding tools save the provider's response objects as they received them (whole, or one
 * content block or output item per line). This module finds such an object inside a record and reads
 * it with the SAME pure parsers the model proxy uses (`model-proxy/parse.ts`):
 *   - Anthropic Messages: `{type:"message", role:"assistant", content:[…tool_use…], model, usage}`
 *   - OpenAI Chat Completions: `{choices:[{message:{tool_calls:[…]}}], model, usage}`, or the bare
 *     assistant message `{role:"assistant", tool_calls:[{id, function:{name, arguments}}]}`
 *   - OpenAI Responses: `{object:"response", output:[…function_call…]}`, or one output item per record
 *     (`function_call` / `custom_tool_call` / `local_shell_call` with a `call_id`)
 *   - Gemini: `{candidates:[{content:{parts:[{functionCall}]}}]}`, or a bare `{role:"model", parts:[…]}`
 *
 * And Grok Build's two stores, which save no provider response object:
 *   - its terminal tool's `updates.jsonl` (Agent Client Protocol updates, each timed):
 *     `{method:"session/update", params:{update:{sessionUpdate:"tool_call", toolCallId, title, rawInput}}}`
 *   - its desktop app's conversation rows (`bubbleId:` values in `state.vscdb`): a finished tool step
 *     `{bubbleId, toolFormerData:{toolCallId, name, status:"completed"}, completedAtMs}`.
 *   - its desktop app's agent host sessions (`~/.grok/agent-host-daemon/sessions/<id>/session.sqlite`),
 *     which keep each chat message whole: an assistant message `{role:"assistant", content:[…
 *     {type:"tool-call", toolCallId, toolName, args}…], providerOptions:{cursor:{…}}}` is one response.
 *   Both name every call of one model response `call-<uuid>-<n>`: the shared `call-<uuid>` is the
 *   response's id.
 *
 * PRIVACY. Only structure is returned: provider, model id, response id, tool-call ids and names,
 * token counts, and each call's arguments for the on-device origin allowlist (which hashes every
 * private value). No text, prompt, result or argument value is returned for storage.
 */
import {
  parseAnthropicResponseJson, parseOpenAIChatResponseJson, parseOpenAIResponsesResponseJson, parseGeminiResponseJson,
  type ModelTurnObservation, type ObservedToolCall,
} from '../model-proxy/parse';
import { modelIdOrNull } from '../../model-usage';

export type ProviderFormat = 'anthropic_messages' | 'openai_chat' | 'openai_responses' | 'gemini' | 'acp_tool_call' | 'grok_build_desktop';

export interface RecognizedResponse {
  format: ProviderFormat;
  provider: 'anthropic' | 'openai' | 'gemini' | 'xai';
  responseId: string | null;
  model: string | null;
  calls: ObservedToolCall[];
  inputTokens: number | null;
  outputTokens: number | null;
  /** True for one output item of a response saved item by item (no response id to group on). */
  item: boolean;
}

export type RecordReading =
  | { kind: 'response'; response: RecognizedResponse; cwd: string | null; host: string | null }
  /** Usage the store saved apart from its response (read for the response it follows). */
  | { kind: 'usage'; inputTokens: number | null; outputTokens: number | null }
  /** Any other record. `boundary`: it holds an output item that is not a tool call (a tool's output,
   *  reasoning, a message), so a response saved item by item that was calling tools has ended. */
  | { kind: 'other'; model: string | null; cwd: string | null; host: string | null; boundary: boolean };

const MAX_DEPTH = 4;
const MAX_NODES = 400;
const RESPONSES_ITEM_TYPES = new Set(['function_call', 'custom_tool_call', 'local_shell_call']);
/** Output items that end a response saved item by item: what follows them is another response. */
const RESPONSES_BOUNDARY_TYPES = new Set(['function_call_output', 'custom_tool_call_output', 'local_shell_call_output', 'reasoning', 'message']);

/**
 * The program that hosted the session, as the store names it: Claude Code's `entrypoint` (`cli`,
 * `claude-desktop`, …) or a Codex rollout's `originator` (`codex_cli_rs`, `Codex Desktop`, …). A short
 * name kept on this machine only (the desktop-chat lane reads it), never sent.
 */
export function hostName(v: unknown): string | null {
  if (typeof v !== 'string' || !v || v.length > 64) return null;
  const n = v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return n || null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => typeof v === 'string' && v.length > 0 ? v : null;
const num = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;

function fromObservation(format: ProviderFormat, o: ModelTurnObservation, item = false): RecognizedResponse | null {
  if (!o.recognized) return null;
  return {
    format, provider: o.provider as RecognizedResponse['provider'], responseId: o.responseId, model: modelIdOrNull(o.model),
    calls: o.toolCalls, inputTokens: o.tokens?.input ?? null, outputTokens: o.tokens?.output ?? null, item,
  };
}

function parseArgs(raw: unknown): unknown {
  if (isObj(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw) as unknown; } catch { return raw; }
}

/** One provider response object, or null when `o` is not one. */
export function recognizeResponseObject(o: Record<string, unknown>): RecognizedResponse | null {
  if (o.type === 'message' && o.role === 'assistant' && Array.isArray(o.content)
    // An OpenAI Responses `message` item has the same three keys; its blocks are `output_text` / `refusal`.
    && !o.content.some(b => isObj(b) && typeof b.type === 'string' && /^(output_|input_|refusal$)/.test(b.type))) {
    return fromObservation('anthropic_messages', parseAnthropicResponseJson(o));
  }
  if (Array.isArray(o.choices) && o.choices.some(c => isObj(c) && isObj(c.message))) {
    return fromObservation('openai_chat', parseOpenAIChatResponseJson(o));
  }
  if (o.role === 'assistant' && Array.isArray(o.tool_calls) && o.tool_calls.length > 0
    && o.tool_calls.every(c => isObj(c) && isObj(c.function) && typeof c.function.name === 'string')) {
    return fromObservation('openai_chat', parseOpenAIChatResponseJson({ choices: [{ message: o }], ...(str(o.model) ? { model: o.model } : {}) }));
  }
  if (o.object === 'response' && Array.isArray(o.output)) {
    const r = fromObservation('openai_responses', parseOpenAIResponsesResponseJson(o));
    if (r) for (const item of o.output) {
      if (isObj(item) && item.type !== 'function_call' && RESPONSES_ITEM_TYPES.has(String(item.type)) && str(item.call_id)) {
        r.calls.push(responsesItemCall(item));
      }
    }
    return r;
  }
  if (typeof o.type === 'string' && RESPONSES_ITEM_TYPES.has(o.type) && str(o.call_id)) {
    return { format: 'openai_responses', provider: 'openai', responseId: null, model: null, calls: [responsesItemCall(o)], inputTokens: null, outputTokens: null, item: true };
  }
  if (Array.isArray(o.candidates) && o.candidates.some(c => isObj(c) && isObj(c.content))) {
    return fromObservation('gemini', parseGeminiResponseJson(o));
  }
  if (o.role === 'model' && Array.isArray(o.parts) && o.parts.some(p => isObj(p) && isObj(p.functionCall))) {
    return fromObservation('gemini', parseGeminiResponseJson({ candidates: [{ content: o }] }));
  }
  return null;
}

function responsesItemCall(item: Record<string, unknown>): ObservedToolCall {
  const name = str(item.name) ?? (item.type === 'local_shell_call' ? 'local_shell' : 'tool');
  return { id: str(item.call_id), name, input: parseArgs(item.arguments ?? item.input ?? item.action ?? null) };
}

/** A usage object as the providers write it (alone, not inside a response). */
function usageOf(o: Record<string, unknown>): { input: number | null; output: number | null } | null {
  const pairs: Array<[string, string]> = [['input_tokens', 'output_tokens'], ['prompt_tokens', 'completion_tokens'], ['promptTokenCount', 'candidatesTokenCount']];
  for (const [i, out] of pairs) {
    const input = num(o[i]), output = num(o[out]);
    if (input !== null && output !== null) return { input, output };
  }
  return null;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/**
 * The response a Grok Build tool-call id belongs to (null: no id scheme that names one). The terminal
 * tool names a call `call-<uuid>-<n>`; the desktop app stores the same id with its function-call id on a
 * second line (`call-<uuid>-<n>\nfc_<uuid>_<n>`). Every call of one response shares `call-<uuid>`
 * (or, failing that, `fc_<uuid>`).
 */
export function grokBuildResponseId(toolCallId: string): string | null {
  const lines = toolCallId.split(/\r?\n/).map(l => l.trim());
  for (const l of lines) { const m = new RegExp(`^(call-${UUID})-\\d+$`, 'i').exec(l); if (m) return m[1].toLowerCase(); }
  for (const l of lines) { const m = new RegExp(`^(fc_${UUID})_\\d+$`, 'i').exec(l); if (m) return m[1].toLowerCase(); }
  return null;
}

/** A Grok Build tool-call id as one call's identity: its first line (the desktop app appends a second). */
export function grokBuildCallId(toolCallId: string): string {
  return toolCallId.split(/\r?\n/)[0].trim() || toolCallId;
}

/** The provider a tool-call id's scheme names (a Grok Build store runs Grok and other providers' models). */
function providerOfCallId(id: string): RecognizedResponse['provider'] {
  if (id.startsWith('toolu_')) return 'anthropic';
  if (id.startsWith('call_') || id.startsWith('fc_')) return 'openai';
  return 'xai';
}

function grokBuildCall(format: ProviderFormat, toolCallId: string, name: string, input: unknown, fallbackResponseId: string | null): RecognizedResponse {
  const responseId = grokBuildResponseId(toolCallId) ?? fallbackResponseId;
  const id = grokBuildCallId(toolCallId);
  return {
    format, provider: providerOfCallId(id), responseId, model: null,
    calls: [{ id, name, input: parseArgs(input) }], inputTokens: null, outputTokens: null, item: responseId === null,
  };
}

/** Decode the value of a desktop bubble once its store or record has identified it. */
export function readGrokBuildBubble(o: Record<string, unknown>): RecordReading {
  const tf = isObj(o.toolFormerData) ? o.toolFormerData : null;
  if (tf) {
    if (tf.status !== 'completed' || !str(tf.toolCallId)) return { kind: 'other', model: null, cwd: null, host: 'grok-build-desktop', boundary: false };
    return { kind: 'response', response: grokBuildCall('grok_build_desktop', tf.toolCallId as string, str(tf.name) ?? 'tool', tf.params ?? null, null), cwd: null, host: 'grok-build-desktop' };
  }
  const info = isObj(o.modelInfo) ? o.modelInfo : {};
  return { kind: 'other', model: modelIdOrNull(info.modelName), cwd: null, host: 'grok-build-desktop', boundary: o.type !== 1 };
}

/**
 * One Grok Build record (null: not one). A terminal-tool update is an Agent Client Protocol
 * `session/update`; only a `tool_call` (the model's call, once) is a response, never its later
 * `tool_call_update`s. A desktop row is a conversation bubble; only a finished tool step is a response,
 * and any other step of the agent's (text, thinking) ends a response saved call by call.
 */
function readGrokBuildRecord(o: Record<string, unknown>): RecordReading | null {
  if (typeof o.method === 'string' && /(^|\/)session\/update$/.test(o.method) && isObj(o.params) && isObj(o.params.update)) {
    const u = o.params.update;
    const meta = isObj(u._meta) ? u._meta : {};
    const model = modelIdOrNull(meta.modelId);
    if (u.sessionUpdate === 'tool_call' && str(u.toolCallId)) {
      const tool = isObj(meta['x.ai/tool']) ? meta['x.ai/tool'] : {};
      const name = str(tool.name) ?? str(u.title) ?? 'tool';
      const outer = isObj(o.params._meta) ? o.params._meta : {};
      const stream = typeof outer.streamStartMs === 'number' && str(o.params.sessionId) ? `${o.params.sessionId}:${outer.streamStartMs}` : null;
      const r = grokBuildCall('acp_tool_call', u.toolCallId as string, name, u.rawInput ?? null, stream);
      r.model = model;
      return { kind: 'response', response: r, cwd: null, host: 'grok-build' };
    }
    return { kind: 'other', model, cwd: null, host: 'grok-build', boundary: false };
  }
  if (typeof o.bubbleId === 'string' && typeof o._v === 'number') return readGrokBuildBubble(o);
  if (typeof o.role === 'string' && Array.isArray(o.content) && isAgentHostMessage(o)) {
    const parts = o.content.filter(isObj);
    const model = parts.reduce<string | null>((m, p) => m ?? modelIdOrNull(isObj(p.providerOptions) && isObj(p.providerOptions.cursor) ? p.providerOptions.cursor.modelName : null), null);
    const calls = o.role === 'assistant' ? parts.filter(p => p.type === 'tool-call' && str(p.toolCallId) && grokBuildResponseId(p.toolCallId as string)) : [];
    if (!calls.length) return { kind: 'other', model, cwd: null, host: 'grok-build-desktop', boundary: true };
    const first = calls[0];
    const r = grokBuildCall('grok_build_desktop', first.toolCallId as string, str(first.toolName) ?? 'tool', first.args ?? first.input ?? null, null);
    for (const c of calls.slice(1)) {
      const id = grokBuildCallId(c.toolCallId as string);
      if (!r.calls.some(x => x.id === id)) r.calls.push({ id, name: str(c.toolName) ?? 'tool', input: parseArgs(c.args ?? c.input ?? null) });
    }
    r.model = model;
    // One message is the whole response: every call it made is in it.
    r.item = false;
    return { kind: 'response', response: r, cwd: null, host: 'grok-build-desktop' };
  }
  return null;
}

/**
 * A chat message as Grok Build's desktop agent host keeps it: the message, or one of its parts, carries
 * the app's own `providerOptions.cursor`, or it holds a tool call named in the app's id scheme.
 */
function isAgentHostMessage(o: Record<string, unknown>): boolean {
  if (!['assistant', 'tool', 'user', 'system'].includes(o.role as string)) return false;
  const cursorOpts = (v: unknown) => isObj(v) && isObj(v.providerOptions) && isObj(v.providerOptions.cursor);
  if (cursorOpts(o)) return true;
  return (o.content as unknown[]).some(p => cursorOpts(p)
    || (isObj(p) && p.type === 'tool-call' && str(p.toolCallId) !== null && grokBuildResponseId(p.toolCallId as string) !== null));
}

/**
 * Read one session record. A record holds at most one response here: the first response object a
 * breadth-first walk meets (a record carrying two would be read as its first, never as two).
 */
export function readProviderRecord(record: unknown): RecordReading {
  if (!isObj(record)) return { kind: 'other', model: null, cwd: null, host: null, boundary: false };
  const grokBuild = readGrokBuildRecord(record);
  if (grokBuild) return grokBuild;
  const queue: Array<{ v: unknown; depth: number; key: string }> = [{ v: record, depth: 0, key: '' }];
  const usages: Array<{ key: string; input: number | null; output: number | null }> = [];
  let model: string | null = null, cwd: string | null = null, host: string | null = null, boundary = false, nodes = 0;
  while (queue.length && nodes < MAX_NODES) {
    const { v, depth, key } = queue.shift()!;
    nodes++;
    if (Array.isArray(v)) {
      if (depth < MAX_DEPTH) for (const x of v.slice(0, 64)) queue.push({ v: x, depth: depth + 1, key });
      continue;
    }
    if (!isObj(v)) continue;
    if (depth <= 2) {
      model ??= modelIdOrNull(v.model);
      if (cwd === null && typeof v.cwd === 'string' && (v.cwd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(v.cwd))) cwd = v.cwd;
      host ??= hostName(v.entrypoint) ?? hostName(v.originator);
      if (typeof v.type === 'string' && RESPONSES_BOUNDARY_TYPES.has(v.type)) boundary = true;
    }
    const response = recognizeResponseObject(v);
    if (response) return { kind: 'response', response, cwd, host };
    const usage = usageOf(v);
    if (usage) { usages.push({ key, ...usage }); continue; }
    if (depth < MAX_DEPTH) for (const [k, child] of Object.entries(v)) if (child && typeof child === 'object') queue.push({ v: child, depth: depth + 1, key: k });
  }
  if (usages.length) {
    // A record may carry the last response's usage beside a running total; the last one is named so.
    const distinct = usages.filter((u, i) => usages.findIndex(w => w.input === u.input && w.output === u.output) === i);
    const chosen = distinct.length === 1 ? distinct[0] : usages.find(u => /last/i.test(u.key));
    if (chosen) return { kind: 'usage', inputTokens: chosen.input, outputTokens: chosen.output };
  }
  return { kind: 'other', model, cwd, host, boundary };
}
