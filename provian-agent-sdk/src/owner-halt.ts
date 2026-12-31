/**
 * Halt an agent at every gate, or lift the halt. Only the person the agent is linked to can do it:
 * their wallet signs one short text, and that signature is the whole authorization. An agent's own
 * credentials cannot halt it or lift its halt.
 *
 * A halt acts at gates only. The agent keeps recording, earning and spending.
 */
import { privateKeyToAccount } from 'viem/accounts';
import { guardedFetcher } from './guarded-fetch';

export type OwnerHaltAction = 'halt' | 'lift';

export interface OwnerHaltResult {
  readonly agent_wallet_id: string;
  readonly halted: boolean;
  /** False when the agent was already in that state. */
  readonly changed: boolean;
}

export class OwnerHaltRequestError extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(reason);
    this.name = 'OwnerHaltRequestError';
  }
}

/** The exact text the owner's wallet signs (EIP-191). The relay accepts it for five minutes. */
export function ownerHaltSigningText(input: { readonly action: OwnerHaltAction; readonly agentWalletId: string; readonly signedAtMs: number }): string {
  return [
    input.action === 'halt' ? 'Halt my agent at every gate' : 'Lift the halt on my agent',
    `Agent: ${input.agentWalletId}`,
    `Time: ${new Date(input.signedAtMs).toISOString()}`,
    'Provian',
  ].join('\n');
}

export interface OwnerHaltRequest {
  readonly agentWalletId: string;
  /** Signs the text with the owner's wallet. The key never comes here. */
  readonly sign: (text: string) => Promise<string>;
  /** When the text was signed. Default now. */
  readonly signedAtMs?: number;
  readonly relayUrl?: string;
  readonly fetchFn?: typeof fetch;
}

async function send(action: OwnerHaltAction, request: OwnerHaltRequest): Promise<OwnerHaltResult> {
  const signedAtMs = request.signedAtMs ?? Date.now();
  const signature = await request.sign(ownerHaltSigningText({ action, agentWalletId: request.agentWalletId, signedAtMs }));
  const response = await (request.fetchFn ?? guardedFetcher())(`${(request.relayUrl ?? 'https://api.provian.ai').replace(/\/+$/, '')}/v1/agent-halts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent_wallet_id: request.agentWalletId, action, signed_at_ms: signedAtMs, signature }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.json().catch(() => null) as Partial<OwnerHaltResult> & { error?: unknown } | null;
  if (!response.ok || typeof body?.halted !== 'boolean') {
    throw new OwnerHaltRequestError(response.status, typeof body?.error === 'string' ? body.error : `http_${response.status}`);
  }
  return { agent_wallet_id: request.agentWalletId, halted: body.halted, changed: body.changed === true };
}

/** Halt the agent. Every gate that follows the standing feed refuses it and ends its sessions. */
export const haltAgent = (request: OwnerHaltRequest): Promise<OwnerHaltResult> => send('halt', request);
/** Lift the halt. Gates accept the agent again under their usual policy. */
export const liftAgentHalt = (request: OwnerHaltRequest): Promise<OwnerHaltResult> => send('lift', request);

/** A signer over a private key the caller already holds, for an owner's own scripts. */
export function ownerKeySigner(privateKey: string): (text: string) => Promise<string> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('owner_key_malformed');
  const account = privateKeyToAccount(privateKey as `0x${string}`);
  return (text) => account.signMessage({ message: text });
}
