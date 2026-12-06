/**
 * When the lock screen asks for Face ID / the passkey by itself.
 *
 * An unlock started while the app is not in front is refused at once (a biometric action needs the
 * app in front). A browser reports a tab that is not showing as the background, so the web app
 * opened in a background tab used to fail its automatic unlock and show "Something went wrong"
 * before the person had seen the page. The automatic unlock therefore starts only while the app is
 * active: after a short delay when it already is, otherwise once it becomes active. An inactive or
 * not-yet-known state waits too, and the state is checked again when the delay ends: an app that
 * left the front during the delay waits for the front again instead of prompting.
 */
export interface AppStateLike {
    readonly currentState: string | null | undefined;
    addEventListener(type: 'change', listener: (state: string) => void): { remove(): void };
}

/** Starts `unlock` once, while the app is active; returns a function that cancels the pending start. */
export function startUnlockWhenInFront(appState: AppStateLike, unlock: () => void, delayMs = 500): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let subscription: { remove(): void } | null = null;
    let done = false;
    const stopWaiting = () => { subscription?.remove(); subscription = null; };
    const wait = () => {
        if (subscription || done) return;
        subscription = appState.addEventListener('change', (state) => {
            if (state !== 'active') return;
            stopWaiting();
            schedule();
        });
    };
    const schedule = () => {
        if (done) return;
        timer = setTimeout(() => {
            timer = null;
            if (appState.currentState !== 'active') { wait(); return; }
            done = true;
            unlock();
        }, delayMs);
    };
    if (appState.currentState === 'active') schedule();
    else wait();
    return () => {
        done = true;
        if (timer) clearTimeout(timer);
        timer = null;
        stopWaiting();
    };
}

/**
 * Watches one unlock attempt for the app leaving the front (a real background, not the inactive
 * state Face ID itself causes). A refusal is treated as "not in front" only when this saw the app
 * in the background at the start or during the attempt: the state read after the prompt has
 * resolved is usually active again and says nothing about why the attempt was refused.
 */
export function watchAttemptForBackground(appState: AppStateLike): { wentBackground(): boolean; stop(): void } {
    let background = appState.currentState === 'background';
    const subscription = appState.addEventListener('change', (state) => {
        if (state === 'background') background = true;
    });
    return {
        wentBackground: () => background,
        stop: () => subscription.remove(),
    };
}
