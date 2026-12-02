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
 * PRIVACY. Only structure is returned: provider, model id, response id, tool-call ids and names,
 * token counts, and each call's arguments for the on-device origin allowlist (which hashes every
 * private value). No text, prompt, result or argument value is returned for storage.
 */
import {
  parseAnthropicResponseJson, parseOpenAIChatResponseJson, parseOpenAIResponsesResponseJson, parseGeminiResponseJson,
  type ModelTurnObservation, type ObservedToolCall,
} from '../model-proxy/parse';
import { modelIdOrNull } from '../../model-usage';

export type ProviderFormat = 'anthropic_messages' | 'openai_chat' | 'openai_responses' | 'gemini';

export interface RecognizedResponse {
  format: ProviderFormat;
  provider: 'anthropic' | 'openai' | 'gemini';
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

/**
 * Read one session record. A record holds at most one response here: the first response object a
 * breadth-first walk meets (a record carrying two would be read as its first, never as two).
 */
export function readProviderRecord(record: unknown): RecordReading {
  if (!isObj(record)) return { kind: 'other', model: null, cwd: null, host: null, boundary: false };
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
