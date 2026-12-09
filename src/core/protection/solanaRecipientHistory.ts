import AsyncStorage from '@react-native-async-storage/async-storage';
import { isValidSolanaAddress } from '../chains/AddressValidator';

export function solanaDisplayEnds(address: string): string {
    return `${address.slice(0, 6)}:${address.slice(-4)}`;
}

function bucketKey(sender: string, recipient: string): string {
    return `provian_solana_recipients:${sender}:${solanaDisplayEnds(recipient)}`;
}

function parseBucket(stored: string | null): string[] {
    if (stored === null) return [];
    const value: unknown = JSON.parse(stored);
    if (!Array.isArray(value) || value.length > 2 || value.some(item => typeof item !== 'string')) {
        throw new Error('Invalid Solana recipient history');
    }
    return value as string[];
}

let writes = Promise.resolve();

/** Two distinct addresses sharing the displayed ends are enough to warn about any
 * third candidate while preserving the distinction between a repeat send and a lookalike. */
export function recordSolanaRecipients(sender: string, recipients: readonly string[]): Promise<void> {
    if (!isValidSolanaAddress(sender)) return Promise.resolve();
    const grouped = new Map<string, string[]>();
    for (const recipient of recipients) {
        if (!isValidSolanaAddress(recipient) || recipient === sender) continue;
        const key = bucketKey(sender, recipient);
        const values = grouped.get(key) ?? [];
        if (values.length < 2 && !values.includes(recipient)) values.push(recipient);
        grouped.set(key, values);
    }
    if (!grouped.size) return Promise.resolve();

    const operation = writes.then(async () => {
        const current = await AsyncStorage.multiGet([...grouped.keys()]);
        const updated: [string, string][] = [];
        for (const [key, stored] of current) {
            const previous = parseBucket(stored);
            const next = [...new Set([...previous, ...grouped.get(key)!])].slice(0, 2);
            if (next.length !== previous.length) updated.push([key, JSON.stringify(next)]);
        }
        if (updated.length) await AsyncStorage.multiSet(updated);
    });
    writes = operation.catch(() => undefined);
    return operation;
}

export async function findKnownSolanaLookalike(sender: string, candidate: string): Promise<string | null> {
    if (!isValidSolanaAddress(sender) || !isValidSolanaAddress(candidate)) return null;
    const bucket = parseBucket(await AsyncStorage.getItem(bucketKey(sender, candidate)));
    return bucket.find(known => known !== candidate && solanaDisplayEnds(known) === solanaDisplayEnds(candidate)) ?? null;
}
