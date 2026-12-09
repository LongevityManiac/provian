import { requireOptionalNativeModule } from 'expo-modules-core';

interface BackgroundMailboxModule {
    addListener(name: 'run' | 'expire', listener: (event: { id: string }) => void): { remove(): void };
    schedule(retry: boolean): Promise<void>;
    finish(id: string, complete: boolean): Promise<void>;
    cancel(): Promise<void>;
}

/** The system grants time to drain. The worker uses only the current process's unlocked caches. */
export function scheduleBackgroundMailbox(drain: (signal: AbortSignal) => Promise<boolean>): () => void {
    const native = requireOptionalNativeModule<BackgroundMailboxModule>('ProvianMailboxBackground');
    if (!native) return () => undefined;
    let running: { id: string; controller: AbortController } | null = null;
    const starts = native.addListener('run', ({ id }) => {
        const controller = new AbortController();
        running = { id, controller };
        void drain(controller.signal).catch(() => false).then(complete => {
            if (running?.id === id) running = null;
            return native.finish(id, complete && !controller.signal.aborted);
        }).catch(() => undefined);
    });
    const expires = native.addListener('expire', ({ id }) => {
        if (running?.id === id) running.controller.abort();
    });
    void native.schedule(true).catch(() => undefined);
    return () => {
        running?.controller.abort();
        starts.remove();
        expires.remove();
        void native.cancel().catch(() => undefined);
    };
}
