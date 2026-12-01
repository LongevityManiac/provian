/**
 * model_usage — the model id(s) and input/output token counts a lane observed for one PE.
 *
 * Structure only (an identifier and two counts, never content) and record-only: no pricing path
 * reads it. The SDK writes the same shape (`provian-agent-sdk/src/observer/model-usage.ts`); a lane
 * whose source does not expose a value leaves it empty, never estimated. Commons job receipts read it
 * from the worker's own presented PEs.
 */

export interface ModelUsage {
  readonly models: readonly string[];
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
}

export const MODEL_USAGE_MAX_MODELS = 8;
export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;
export const MODEL_USAGE_MAX_TOKENS = 1e12;

const count = (v: unknown): number | null | undefined =>
  v === null || v === undefined ? null
    : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MODEL_USAGE_MAX_TOKENS ? v : undefined;

/** The model_usage value, `null` when absent, or `undefined` when present but malformed. */
export function parseModelUsage(raw: unknown): ModelUsage | null | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.models) || o.models.length > MODEL_USAGE_MAX_MODELS
    || !o.models.every(m => typeof m === 'string' && MODEL_ID_RE.test(m))) return undefined;
  const input = count(o.input_tokens), output = count(o.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  if (Object.keys(o).some(k => !['models', 'input_tokens', 'output_tokens'].includes(k))) return undefined;
  return { models: [...new Set(o.models as string[])], input_tokens: input, output_tokens: output };
}
