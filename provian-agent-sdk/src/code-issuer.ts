/**
 * code-issuer — whose connection code this is, as the relay's code check names it: the person's
 * public Commons name and, for a fleet code, the issuing agent's public name. Nothing else.
 */

/** Whose connection code this is, as the relay's code check names it: public names only. */
export interface CodeIssuer {
  kind: 'human' | 'fleet';
  humanDisplayName?: string;
  issuingAgentDisplayName?: string;
}

/** A public name as printed: control characters removed, at most 100 characters. */
function printableName(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return t.length > 0 && t.length <= 100 ? t : undefined;
}

/** Parse the code check's `issuer` (pure). Anything malformed is null. */
export function parseCodeIssuer(body: unknown): CodeIssuer | null {
  if (!body || typeof body !== 'object') return null;
  const issuer = (body as { issuer?: unknown }).issuer;
  if (!issuer || typeof issuer !== 'object') return null;
  const r = issuer as Record<string, unknown>;
  if (r.kind !== 'human' && r.kind !== 'fleet') return null;
  const human = printableName(r.human_display_name);
  const agent = printableName(r.issuing_agent_display_name);
  return { kind: r.kind, ...(human ? { humanDisplayName: human } : {}), ...(agent ? { issuingAgentDisplayName: agent } : {}) };
}

