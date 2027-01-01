/**
 * Stop an agent at every gate, or let it back in. The person it is linked to signs one short text
 * with their own wallet, and that signature is the whole authorization: the same request the CLI,
 * the SDK or any other app sends. It acts at gates only.
 */
import { ActionWallet } from '../security/ActionWallet';
import { assertBiometricAction, type BiometricAction } from '../security/biometricAction';
import SeedManager from '../wallet/SeedManager';

export type OwnerHaltAction = 'halt' | 'lift';

const FIRST_LINE: Record<OwnerHaltAction, string> = { halt: 'Halt my agent at every gate', lift: 'Lift the halt on my agent' };

/** The exact text the relay checks (`provian-backend/src/core/agent-wallet/owner-halt.ts`). */
export function ownerHaltSigningText(action: OwnerHaltAction, agentWalletId: string, signedAtMs: number): string {
    return [FIRST_LINE[action], `Agent: ${agentWalletId}`, `Time: ${new Date(signedAtMs).toISOString()}`, 'Provian'].join('\n');
}

/** The relay's refusals, by the code it answers with. Each comes before anything is changed. */
const REFUSED: readonly string[] = [
    'rate_limited', 'signature_expired', 'signature_invalid', 'not_the_owner', 'signature_out_of_date',
    'agent_wallet_id, action (halt|lift), signed_at_ms and signature are required',
];
/** Whether a failed request surely changed nothing. Any other failure, a lost reply above all, may hide a halt that took effect. */
export const ownerHaltRefused = (error: string): boolean => REFUSED.includes(error);

export interface SignedOwnerHalt {
    readonly agent_wallet_id: string;
    readonly action: OwnerHaltAction;
    readonly signed_at_ms: number;
    readonly signature: string;
}

export async function signOwnerHalt(action: OwnerHaltAction, agentWalletId: string, biometricAction: BiometricAction, nowMs: number = Date.now()): Promise<SignedOwnerHalt> {
    assertBiometricAction(biometricAction);
    const wallet = new ActionWallet(await SeedManager.getEVMPrivateKey(biometricAction), biometricAction);
    return { agent_wallet_id: agentWalletId, action, signed_at_ms: nowMs, signature: await wallet.signMessage(ownerHaltSigningText(action, agentWalletId, nowMs)) };
}
