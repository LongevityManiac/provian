/**
 * model_usage — the model id(s) and input/output token counts a lane observed for one PE.
 *
 * Structure only: a model identifier and two counts, never content. Record-only: no price reads
 * it. A lane whose source does not expose a value leaves it empty (`models: []`, `null` counts);
 * nothing is ever estimated. The relay accepts the same shape (`core/provenance/model-usage.ts`).
 */

export interface ModelUsage {
  /** Model ids the source named, in first-seen order (at most MODEL_USAGE_MAX_MODELS). */
  models: string[];
  input_tokens: number | null;
  output_tokens: number | null;
}

export const MODEL_USAGE_MAX_MODELS = 8;
/** A model id as providers write it: letters, digits and `._:/@-`, at most 120 characters. */
export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;
/** No single response or session reports more than this many tokens. */
export const MODEL_USAGE_MAX_TOKENS = 1e12;

export function modelIdOrNull(value: unknown): string | null {
  return typeof value === 'string' && MODEL_ID_RE.test(value) ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MODEL_USAGE_MAX_TOKENS ? value : null;
}

/** The usage a source exposed, or null when it exposed neither a model nor a count. */
export function modelUsage(models: ReadonlyArray<unknown>, inputTokens: unknown, outputTokens: unknown): ModelUsage | null {
  const ids: string[] = [];
  for (const m of models) {
    const id = modelIdOrNull(m);
    if (id && !ids.includes(id) && ids.length < MODEL_USAGE_MAX_MODELS) ids.push(id);
  }
  const input = count(inputTokens), output = count(outputTokens);
  if (!ids.length && input === null && output === null) return null;
  return { models: ids, input_tokens: input, output_tokens: output };
}

/** Sum usages for one PE that spans several responses; a count is known only if every part knew it. */
export function sumModelUsage(parts: ReadonlyArray<ModelUsage | null>): ModelUsage | null {
  const present = parts.filter((p): p is ModelUsage => p !== null);
  if (!present.length) return null;
  const all = (k: 'input_tokens' | 'output_tokens'): number | null =>
    present.length === parts.length && present.every(p => p[k] !== null) ? present.reduce((s, p) => s + (p[k] as number), 0) : null;
  return modelUsage(present.flatMap(p => p.models), all('input_tokens'), all('output_tokens'));
}
