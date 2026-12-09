import { requireOptionalNativeModule } from 'expo-modules-core';
import type { MeterAnswer } from './meterTransport';

interface BackgroundMailboxModule {
    needsCredential(): Promise<boolean>;
    install(credential: string, scope: string, relay: string, renewAt: number): Promise<void>;
    receive(): Promise<number>;
    staged(after: string): Promise<{ name: string; text: string } | null>;
    remove(name: string): Promise<void>;
    writeMeterFile(path: string, text: string): Promise<void>;
    cancel(): Promise<void>;
}

const nativeMailbox = () => requireOptionalNativeModule<BackgroundMailboxModule>('ProvianMailboxBackground');
const CREDENTIAL_PATH = '/v1/meter/mobile/mailbox/receipt/credential';

export interface StagedMailbox {
    staged(after: string): Promise<{ name: string; text: string } | null>;
    remove(name: string): Promise<void>;
}

export function stagedMailbox(): StagedMailbox | undefined {
    return nativeMailbox() ?? undefined;
}

export async function writeMailboxMeterFile(path: string, text: string): Promise<void> {
    const native = nativeMailbox();
    if (!native?.writeMeterFile) throw new Error('durable_mailbox_storage_unavailable');
    await native.writeMeterFile(path, text);
}

let generation = 0;
let refreshing: Promise<void> | null = null;

/** Wallet auth is needed only to provision the restricted native receiver on a normal unlock. */
export function refreshBackgroundMailbox(
    request: (path: string) => Promise<MeterAnswer>,
    getRelay: () => Promise<string>,
    onReceived: () => Promise<void>,
): void {
    const native = nativeMailbox();
    if (!native || refreshing) return;
    const current = generation;
    refreshing = (async () => {
        if (await native.needsCredential()) {
            const grant = await request(CREDENTIAL_PATH);
            if (grant.status !== 200 || !grant.body || typeof grant.body !== 'object') return;
            const { credential, scope, renew_at_ms: renewAt } = grant.body as Record<string, unknown>;
            if (typeof credential !== 'string' || typeof scope !== 'string' || typeof renewAt !== 'number') return;
            const relay = await getRelay();
            if (current !== generation) return;
            await native.install(credential, scope, relay, renewAt);
        }
        if (current !== generation) return;
        // Import what the OS already received while the networking pass continues.
        const transfer = native.receive();
        try {
            await onReceived();
        } finally {
            const moved = await transfer;
            if (current === generation && moved > 0) await onReceived();
        }
    })().catch(() => undefined).finally(() => { refreshing = null; });
}

export async function stopBackgroundMailbox(): Promise<void> {
    generation += 1;
    await nativeMailbox()?.cancel().catch(() => undefined);
}
