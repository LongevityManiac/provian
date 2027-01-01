/**
 * The link that opens an agent's halt control in its owner's Provian app (docs/BURN_TO_PRESENT.md,
 * "Halting your agent"). It names the agent and nothing else: the owner reads what a halt does and
 * approves it there. The app carries an identical copy of this file.
 */
export const AGENT_HALT_URL = 'https://app.provian.ai/agent-halt';

export type HaltLinkAgent =
  | { readonly kind: 'wallet'; readonly walletId: string }
  /** `aw-<id>.provian.ai`, the hostname made from a wallet id (lowercased). */
  | { readonly kind: 'wallet_host'; readonly id: string }
  /** `<name>.provian.ai`, a name the agent claimed. */
  | { readonly kind: 'name'; readonly name: string };

/** An agent's wallet id or its provian.ai hostname, in lower case. Anything else is null. */
export function readHaltLinkAgent(agent: unknown): HaltLinkAgent | null {
  if (typeof agent !== 'string') return null;
  if (/^wallet_aw_[A-Za-z0-9-]{8,128}$/.test(agent)) return { kind: 'wallet', walletId: agent };
  const label = /^([a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9]))\.provian\.ai$/.exec(agent)?.[1];
  if (label === undefined || label.startsWith('xn--')) return null;
  // No claimed name starts with `aw-` on a hostname, so the two can't be mistaken for each other.
  if (label.startsWith('aw-')) return label.length >= 11 ? { kind: 'wallet_host', id: label.slice(3) } : null;
  return label.length <= 32 ? { kind: 'name', name: label } : null;
}

/**
 * A link any app or site can show beside an agent. `agent` is its hostname (`atlas.provian.ai`) or
 * its wallet id (`wallet_aw_…`). Opening it halts nothing, and only the owner gets to the control.
 */
export function agentHaltLink(agent: string): string {
  if (readHaltLinkAgent(agent) === null) throw new TypeError('agent must be an agent wallet id (wallet_aw_…) or its hostname on provian.ai, in lower case');
  return `${AGENT_HALT_URL}#a=${agent}`;
}
