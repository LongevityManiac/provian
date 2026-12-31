/**
 * `provian halt` and `provian lift` — an agent's owner stops it at every gate, or lets it back in.
 *
 * The owner's wallet signs. Its key is not asked for here: with no signature the command prints the
 * text to sign and the command to finish with. An owner's own script can set PROVIAN_OWNER_KEY.
 */
import { haltAgent, liftAgentHalt, ownerHaltSigningText, ownerKeySigner, type OwnerHaltAction, type OwnerHaltRequest, type OwnerHaltResult } from '@provian/agent-sdk';

type CommandResult = Record<string, unknown>;
type Flags = Record<string, string | boolean>;

export interface HaltCliDeps {
  send: (action: OwnerHaltAction, request: OwnerHaltRequest) => Promise<OwnerHaltResult>;
  env: NodeJS.ProcessEnv;
  now: () => number;
}

const flag = (flags: Flags, name: string): string | null => (typeof flags[name] === 'string' && flags[name] !== '' ? flags[name] as string : null);

export async function cmdHalt(action: OwnerHaltAction, positionals: readonly string[], flags: Flags, depsIn: Partial<HaltCliDeps> = {}): Promise<CommandResult | null> {
  if (flags.help) {
    printHaltHelp();
    return null;
  }
  const deps: HaltCliDeps = { send: (a, r) => (a === 'halt' ? haltAgent(r) : liftAgentHalt(r)), env: process.env, now: Date.now, ...depsIn };
  const agentWalletId = positionals[0] ?? flag(flags, 'agent');
  if (!agentWalletId) return { status: 'error', error: `Usage: provian ${action} <agent_wallet_id> [--signature <0x…> --signed-at <ms>]` };
  const signature = flag(flags, 'signature');
  const signedAt = flag(flags, 'signed-at');
  const ownerKey = deps.env.PROVIAN_OWNER_KEY?.trim();
  if ((signature === null) !== (signedAt === null)) return { status: 'error', error: 'pass --signature and --signed-at together' };
  if (signature === null && !ownerKey) {
    const signedAtMs = deps.now();
    return {
      status: 'signature_needed',
      sign_this_text: ownerHaltSigningText({ action, agentWalletId, signedAtMs }),
      with: 'the wallet this agent is linked to, as a plain message (EIP-191)',
      then_run: `provian ${action} ${agentWalletId} --signed-at ${signedAtMs} --signature <0x…>`,
      expires_in_minutes: 5,
    };
  }
  const relayUrl = deps.env.PROVIAN_RELAY_URL?.trim();
  try {
    const result = await deps.send(action, {
      agentWalletId,
      sign: signature !== null ? async () => signature : ownerKeySigner(ownerKey as string),
      ...(signedAt !== null ? { signedAtMs: Number(signedAt) } : {}),
      ...(relayUrl ? { relayUrl } : {}),
    });
    return {
      status: 'ok', ...result,
      note: result.halted
        ? 'No gate gets a new presentation from this agent now. Gates that follow the standing feed end its sessions within minutes. It keeps recording, earning and spending.'
        : 'Gates accept this agent again under their usual policy, within minutes.',
    };
  } catch (err) {
    return { status: 'error', error: (err as Error).message };
  }
}

export function printHaltHelp(): void {
  console.log(`provian halt <agent_wallet_id>   stop your agent at every gate
provian lift <agent_wallet_id>   let it back in

  Only the person the agent is linked to can do this. The command prints a text to
  sign with that wallet, and the command to finish with. It never asks for the key.

    --signature <0x…> --signed-at <ms>   the signed text and the time in it
    PROVIAN_OWNER_KEY                    for your own scripts: sign here instead.
                                         Never set it where the agent can read it.

  A halt acts at gates only. The agent keeps recording, earning and spending.
`);
}
