import type { SolanaParsedTx } from '../chains/solana/SolanaRpc';
import { isValidSolanaAddress } from '../chains/AddressValidator';

/** Direct transfers authorized by this wallet. Balance deltas alone cannot
 * attribute another signer’s credit to the wallet’s outgoing transfer. */
export function solanaOutgoingRecipients(tx: SolanaParsedTx, wallet: string): string[] {
    const { meta } = tx;
    const { accountKeys, instructions } = tx.transaction.message;
    if (!meta || meta.err !== null || !accountKeys.some(key => typeof key !== 'string' && key.pubkey === wallet && key.signer === true)) {
        return [];
    }

    const tokenOwners = new Map<string, string | null>();
    for (const balance of [...(meta.preTokenBalances ?? []), ...(meta.postTokenBalances ?? [])]) {
        const key = accountKeys[balance.accountIndex];
        const address = typeof key === 'string' ? key : key?.pubkey;
        if (!address || !balance.owner) continue;
        const previous = tokenOwners.get(address);
        tokenOwners.set(address, previous === undefined || previous === balance.owner ? balance.owner : null);
    }

    const recipients = new Set<string>();
    for (const instruction of instructions) {
        const details = instruction.parsed?.info;
        if (!details || typeof details.destination !== 'string') continue;
        let recipient: string | undefined;
        if (instruction.program === 'system' && instruction.parsed?.type === 'transfer'
            && details.source === wallet && typeof details.lamports === 'number' && details.lamports > 0) {
            recipient = details.destination;
        } else if (instruction.program === 'spl-token' &&
            (instruction.parsed?.type === 'transfer' || instruction.parsed?.type === 'transferChecked') &&
            details.authority === wallet && typeof details.source === 'string' && tokenOwners.get(details.source) === wallet) {
            const checked = details.tokenAmount as { amount?: unknown } | undefined;
            const amount = instruction.parsed.type === 'transferChecked' ? checked?.amount : details.amount;
            if (typeof amount === 'string' && /^0*[1-9][0-9]*$/.test(amount)) recipient = tokenOwners.get(details.destination) ?? undefined;
        }
        if (recipient && recipient !== wallet && isValidSolanaAddress(recipient)) recipients.add(recipient);
    }
    return [...recipients];
}
