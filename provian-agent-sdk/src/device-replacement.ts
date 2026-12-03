/**
 * device-replacement — setting up Provian never silently replaces the device this computer
 * already is.
 *
 * `~/.provian/credentials` names ONE device: either a person's own computer (owner type human,
 * the default) or an agent's computer (owner type agent, with the agent's wallet). Whatever runs
 * on this machine afterwards mints to that owner. So a setup line for the other kind of owner, or
 * for a different agent, must not overwrite it: pasting an agent's install line on a person's own
 * laptop would move every one of their coding turns to the agent's wallet, and pasting a
 * computer's setup line on an agent's machine would take the agent's work away from it.
 *
 * Such a setup stops before it writes anything and says what this computer already is and how to
 * proceed deliberately: run the line on the agent's own computer (or under another user account),
 * or set PROVIAN_REPLACE_DEVICE=1 on the line to replace this computer's device on purpose.
 * Re-running a line for the SAME owner (the way an install updates and repairs itself) is never
 * refused.
 */
import type { ProvianCredentials } from './scripts/credentials';

/** The variable that says, on the line itself, that replacing this computer's device is intended. */
export const REPLACE_DEVICE_ENV = 'PROVIAN_REPLACE_DEVICE';

/** Who a setup is about to make this computer's device for. */
export type IncomingDeviceOwner =
  | { ownerType: 'human' }
  | { ownerType: 'agent'; agentWalletId?: string };

/** Thrown (before anything is written) when a setup would replace a different owner's device. */
export class DeviceReplacementRefused extends Error {
  readonly lines: readonly string[];
  constructor(lines: readonly string[]) {
    super(lines.join(' ').replace(/\s+/g, ' ').trim());
    this.name = 'DeviceReplacementRefused';
    this.lines = lines;
  }
}

function shortWallet(id: string): string {
  return id.length <= 14 ? id : `${id.slice(0, 8)}…${id.slice(-6)}`;
}

/** Did the person say, on the line, to replace this computer's device? Only the exact value 1. */
export function replaceDeviceRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[REPLACE_DEVICE_ENV] ?? '').trim() === '1';
}

/**
 * The refusal for replacing `existing` with a device for `incoming`, or null when the setup may
 * write. Pure. Credentials with no device key are not a device (nothing to replace).
 */
export function deviceReplacementRefusal(
  existing: Partial<ProvianCredentials> | null,
  incoming: IncomingDeviceOwner,
  env: NodeJS.ProcessEnv = process.env,
): string[] | null {
  if (!existing || typeof existing.deviceKey !== 'string' || existing.deviceKey.length === 0) return null;
  if (replaceDeviceRequested(env)) return null;
  const existingOwner = existing.ownerType === 'agent' ? 'agent' : 'human';
  const name = existing.deviceName ? ` ("${existing.deviceName}")` : '';
  const deliberately = `  To replace it on purpose, add ${REPLACE_DEVICE_ENV}=1 to the same line and run it again.`;
  if (existingOwner === 'human' && incoming.ownerType === 'agent') {
    return [
      `  This computer${name} is already set up as a person's own Provian device, so the work done here earns for that person.`,
      '  Setting up an agent here would move that work to the agent\'s wallet, so nothing was changed.',
      '  Run the agent\'s line on the agent\'s own computer, or under a separate user account on this one.',
      deliberately,
    ];
  }
  if (existingOwner === 'agent' && incoming.ownerType === 'human') {
    const wallet = existing.agentWalletId ? ` (wallet ${shortWallet(existing.agentWalletId)})` : '';
    return [
      `  This computer${name} is already set up as an agent's Provian device${wallet}, so the work done here earns for that agent.`,
      '  Setting it up as your own computer would take that work away from the agent, so nothing was changed.',
      '  Run your computer\'s line on your own computer, or under a separate user account on this one.',
      deliberately,
    ];
  }
  if (existingOwner === 'agent' && incoming.ownerType === 'agent'
    && incoming.agentWalletId && existing.agentWalletId && incoming.agentWalletId !== existing.agentWalletId) {
    return [
      `  This computer${name} is already the device of another agent (wallet ${shortWallet(existing.agentWalletId)}), so the work done here earns for that agent.`,
      `  Setting it up for this agent (wallet ${shortWallet(incoming.agentWalletId)}) would move that work, so nothing was changed.`,
      '  Run this agent\'s line on its own computer, or under a separate user account on this one.',
      deliberately,
    ];
  }
  return null;
}

/** Throw DeviceReplacementRefused when `deviceReplacementRefusal` refuses. */
export function assertDeviceReplacementAllowed(
  existing: Partial<ProvianCredentials> | null,
  incoming: IncomingDeviceOwner,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const refusal = deviceReplacementRefusal(existing, incoming, env);
  if (refusal) throw new DeviceReplacementRefused(refusal);
}
