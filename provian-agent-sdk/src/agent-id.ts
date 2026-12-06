/**
 * The agent id a new agent wallet registers under.
 *
 * The relay accepts an agent id of 1–200 letters, digits, '.', '_' or '-', and gives each id to one
 * wallet only. When no id is given, the wallet takes its id from the agent's display name. A name that
 * is already a valid id is used exactly as it is, so a re-run with the same name resumes the same
 * registration. Any other name ("My Agent", "Café Bot", "エージェント") becomes its readable part,
 * each run of other characters turned into one '-', followed by '-' and eight hex characters of a hash
 * of the exact name: two different names never share an id ("My Agent" is not "My-Agent"), and the
 * same name always gives the same id. A name with no readable part takes the host name as its readable
 * part (else "agent"), still with its own hash. An id the caller names explicitly is never rewritten:
 * an invalid one is refused with a plain explanation.
 */

import { createHash } from 'crypto';

export const AGENT_ID_SHAPE = /^[a-zA-Z0-9._-]{1,200}$/;
export const AGENT_NAME_MAX_LENGTH = 100;
const NAME_HASH_LENGTH = 8;

/** A string's readable id characters: each run of other characters as one '-', trimmed. */
function readablePart(value: string, maxLength: number): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, maxLength)
    .replace(/[-.]+$/g, '');
}

/** Eight hex characters naming the exact display name. */
function nameHash(name: string): string {
  return createHash('sha256').update(name.normalize('NFC'), 'utf8').digest('hex').slice(0, NAME_HASH_LENGTH);
}

/**
 * A display name as an agent id: the name itself when it is already a valid id, otherwise its
 * readable part (or the host name's, else "agent") with a hash of the exact name.
 */
export function agentIdFromName(name: string, hostName = ''): string {
  if (AGENT_ID_SHAPE.test(name)) return name;
  const room = 200 - NAME_HASH_LENGTH - 1;
  const base = readablePart(name, room) || readablePart(hostName, room) || 'agent';
  return `${base}-${nameHash(name)}`;
}

export type AgentIdResolution =
  | { readonly ok: true; readonly agentId: string; readonly agentName: string }
  | { readonly ok: false; readonly error: string };

/**
 * The agent id and display name for `create-agent-wallet`: the explicit `--agent-id`, else the
 * session's id, else the id of a registration already prepared here under this name, else one made
 * from the display name.
 */
export function resolveAgentIdentity(input: {
  readonly explicitId?: string;
  readonly sessionId?: string;
  /** The id of a registration already prepared on this machine for this same display name. */
  readonly pendingId?: string;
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
  // An id this machine already registered or prepared resumes exactly, whatever rule made it.
  for (const resumed of [input.sessionId, input.pendingId]) {
    if (resumed !== undefined && AGENT_ID_SHAPE.test(resumed)) return { ok: true, agentId: resumed, agentName };
  }
  return { ok: true, agentId: agentIdFromName(agentName, input.hostName), agentName };
}
