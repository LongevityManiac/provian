/**
 * The agent id a new agent wallet registers under.
 *
 * The relay accepts an agent id of 1–200 letters, digits, '.', '_' or '-'. When no id is given, the
 * wallet takes its id from the agent's display name, and a display name may hold spaces or other
 * characters ("My Agent"). Such a name becomes an id by turning each run of other characters into one
 * '-' ("My-Agent"); a name that is already a valid id is used exactly as it is, so a re-run with the
 * same name resumes the same registration. An id the caller names explicitly is never rewritten: an
 * invalid one is refused with a plain explanation.
 */

export const AGENT_ID_SHAPE = /^[a-zA-Z0-9._-]{1,200}$/;
export const AGENT_NAME_MAX_LENGTH = 100;

/** A display name as an agent id, or null when nothing usable is left of it. */
export function agentIdFromName(name: string): string | null {
  if (AGENT_ID_SHAPE.test(name)) return name;
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .slice(0, 200)
    .replace(/^[-.]+|[-.]+$/g, '');
  return AGENT_ID_SHAPE.test(slug) ? slug : null;
}

export type AgentIdResolution =
  | { readonly ok: true; readonly agentId: string; readonly agentName: string }
  | { readonly ok: false; readonly error: string };

/**
 * The agent id and display name for `create-agent-wallet`: the explicit `--agent-id`, else the
 * session's id, else one made from the display name, else one made from the host name.
 */
export function resolveAgentIdentity(input: {
  readonly explicitId?: string;
  readonly sessionId?: string;
  readonly name: string;
  readonly hostName: string;
}): AgentIdResolution {
  const agentName = input.name;
  if (agentName.length === 0 || agentName.length > AGENT_NAME_MAX_LENGTH) {
    return { ok: false, error: `The agent name must be 1 to ${AGENT_NAME_MAX_LENGTH} characters; "${agentName.slice(0, 40)}${agentName.length > 40 ? '…' : ''}" is ${agentName.length}.` };
  }
  if (input.explicitId !== undefined) {
    if (AGENT_ID_SHAPE.test(input.explicitId)) return { ok: true, agentId: input.explicitId, agentName };
    return { ok: false, error: `--agent-id "${input.explicitId.slice(0, 60)}" is not a valid agent id: use 1 to 200 letters, digits, '.', '_' or '-', with no spaces.` };
  }
  for (const candidate of [input.sessionId, agentName, input.hostName]) {
    if (candidate === undefined || candidate.length === 0) continue;
    const agentId = agentIdFromName(candidate);
    if (agentId) return { ok: true, agentId, agentName };
  }
  return { ok: false, error: `No agent id can be made from the name "${agentName.slice(0, 40)}". Pass one with --agent-id, using letters, digits, '.', '_' or '-'.` };
}
