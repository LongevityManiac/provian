/**
 * When the lock screen asks for Face ID / the passkey by itself.
 *
 * An unlock started while the app is in the background is refused at once (a biometric action needs
 * the app in front). A browser reports a tab that is not showing as the background, so the web app
 * opened in a background tab used to fail its automatic unlock and show "Something went wrong"
 * before the person had seen the page. The automatic unlock therefore starts only once the app is
 * in front: at once (after a short delay) when it already is, otherwise when it comes to the front.
 */
export interface AppStateLike {
    readonly currentState: string | null | undefined;
    addEventListener(type: 'change', listener: (state: string) => void): { remove(): void };
}

/** Starts `unlock` when the app is in front; returns a function that cancels the pending start. */
export function startUnlockWhenInFront(appState: AppStateLike, unlock: () => void, delayMs = 500): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let subscription: { remove(): void } | null = null;
    const schedule = () => { timer = setTimeout(() => { timer = null; unlock(); }, delayMs); };
    if (appState.currentState !== 'background') {
        schedule();
    } else {
        subscription = appState.addEventListener('change', (state) => {
            if (state !== 'active') return;
            subscription?.remove();
            subscription = null;
            schedule();
        });
    }
    return () => {
        if (timer) clearTimeout(timer);
        timer = null;
        subscription?.remove();
        subscription = null;
    };
}
