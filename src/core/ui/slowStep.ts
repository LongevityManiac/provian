/**
 * A step the person waits on that can take noticeably long (recording a wallet's ownership on the
 * Base network, for example). While one runs, the screen says what is happening (SlowStepNotice), so
 * a spinner is never the only sign of progress.
 */
export type SlowStepKind = 'ownership_on_chain';

const running = new Map<number, { kind: SlowStepKind; startedAt: number }>();
const listeners = new Set<() => void>();
let nextId = 1;

function notify(): void {
    for (const listener of [...listeners]) listener();
}

/** The slow step that started first among those still running, if any. */
export function currentSlowStep(): { kind: SlowStepKind; startedAt: number } | null {
    let first: { kind: SlowStepKind; startedAt: number } | null = null;
    for (const step of running.values()) if (!first || step.startedAt < first.startedAt) first = step;
    return first;
}

export function onSlowStepChange(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/** Run `work` as a slow step: shown while it runs, cleared when it ends however it ends. */
export async function asSlowStep<T>(kind: SlowStepKind, work: () => Promise<T>): Promise<T> {
    const id = nextId++;
    running.set(id, { kind, startedAt: Date.now() });
    notify();
    try {
        return await work();
    } finally {
        running.delete(id);
        notify();
    }
}
