/**
 * When the app reads the relay again — the one cadence every background read follows.
 *
 * Phones read on open, on returning to the foreground, on a received push, and when the person
 * acts (a screen gains focus, a pull-to-refresh, a submit). They keep no repeating timer: a push
 * already says something changed, and a timer re-reading every 30 s while nothing changed was most
 * of the relay's traffic.
 *
 * The web app has no push, so it reads when its window gains focus or its tab becomes visible, and
 * every 5 minutes while the tab is visible. A hidden tab runs no timer at all.
 *
 * Short reads that are part of something the person is waiting on (a payment's status, an open
 * conversation, a pairing code) keep their own polls; `startVisibleInterval` lets them skip their
 * ticks while the app cannot be seen.
 *
 * Everything here takes a `RefreshEnvironment`, so the rules are testable without a device.
 */
import { AppState, Platform } from 'react-native';
import { onAttentionRefresh } from '../attention/attentionRefresh';

/** The web app's background refresh while its tab is visible. */
export const WEB_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** A burst of triggers (a push storm, focus + visibility together) inside this window reads once. */
export const REFRESH_COALESCE_MS = 400;

export interface VisibilityDocument {
    readonly visibilityState: string;
    addEventListener(type: 'visibilitychange', listener: () => void): void;
    removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface FocusTarget {
    addEventListener(type: 'focus', listener: () => void): void;
    removeEventListener(type: 'focus', listener: () => void): void;
}

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface RefreshEnvironment {
    /** The web app (Expo web export); otherwise a phone. */
    readonly web: boolean;
    /** Native: subscribe to app-state changes ('active' | 'background' | 'inactive'). */
    readonly onAppStateChange: (listener: (state: string) => void) => () => void;
    readonly currentAppState: () => string;
    /** Web only: the page's document and window. Null on a phone. */
    readonly document: VisibilityDocument | null;
    readonly window: FocusTarget | null;
    readonly setInterval: (fn: () => void, ms: number) => TimerHandle;
    readonly clearInterval: (handle: TimerHandle) => void;
    readonly setTimeout: (fn: () => void, ms: number) => TimerHandle;
    readonly clearTimeout: (handle: TimerHandle) => void;
}

function browserDocument(): VisibilityDocument | null {
    const doc = (globalThis as { document?: VisibilityDocument }).document;
    return doc && typeof doc.addEventListener === 'function' ? doc : null;
}

function browserWindow(): FocusTarget | null {
    const win = (globalThis as { window?: FocusTarget }).window;
    return win && typeof win.addEventListener === 'function' ? win : null;
}

/** The running app's environment. */
export function defaultRefreshEnvironment(): RefreshEnvironment {
    const web = Platform.OS === 'web';
    return {
        web,
        onAppStateChange: (listener) => {
            const sub = AppState.addEventListener('change', (state) => listener(String(state)));
            return () => sub.remove();
        },
        currentAppState: () => String(AppState.currentState),
        document: web ? browserDocument() : null,
        window: web ? browserWindow() : null,
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (handle) => clearInterval(handle),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle),
    };
}

/** Whether the person can see the app now: a visible tab on the web, the foreground on a phone. */
export function appVisible(env: RefreshEnvironment): boolean {
    if (env.web) return (env.document?.visibilityState ?? 'visible') === 'visible';
    return env.currentAppState() === 'active';
}

/**
 * Call `onRefresh` when the app comes back into view: on a phone when it returns to the foreground;
 * on the web when the window gains focus, when the tab becomes visible, and every
 * `WEB_REFRESH_INTERVAL_MS` while it stays visible (the timer stops while the tab is hidden).
 * Returns the unsubscribe.
 */
export function watchAppRefresh(
    onRefresh: () => void,
    env: RefreshEnvironment = defaultRefreshEnvironment(),
    webIntervalMs: number = WEB_REFRESH_INTERVAL_MS,
): () => void {
    if (!env.web) {
        let previous = env.currentAppState();
        const off = env.onAppStateChange((state) => {
            const wasActive = previous === 'active';
            previous = state;
            if (state === 'active' && !wasActive) onRefresh();
        });
        return off;
    }

    let timer: TimerHandle | null = null;
    const startTimer = () => {
        if (timer === null) timer = env.setInterval(onRefresh, webIntervalMs);
    };
    const stopTimer = () => {
        if (timer !== null) env.clearInterval(timer);
        timer = null;
    };
    const onVisibility = () => {
        if (appVisible(env)) {
            startTimer();
            onRefresh();
        } else {
            stopTimer();
        }
    };
    const onFocus = () => onRefresh();
    env.document?.addEventListener('visibilitychange', onVisibility);
    env.window?.addEventListener('focus', onFocus);
    if (appVisible(env)) startTimer();
    return () => {
        stopTimer();
        env.document?.removeEventListener('visibilitychange', onVisibility);
        env.window?.removeEventListener('focus', onFocus);
    };
}

/**
 * One call for a burst of requests: the first request opens a `windowMs` window, every request
 * inside it joins, and `fn` runs once when it closes.
 */
export function createCoalescer(
    fn: () => void,
    windowMs: number = REFRESH_COALESCE_MS,
    env: Pick<RefreshEnvironment, 'setTimeout' | 'clearTimeout'> = defaultRefreshEnvironment(),
): { request: () => void; cancel: () => void } {
    let pending: TimerHandle | null = null;
    return {
        request: () => {
            if (pending !== null) return;
            pending = env.setTimeout(() => {
                pending = null;
                fn();
            }, windowMs);
        },
        cancel: () => {
            if (pending !== null) env.clearTimeout(pending);
            pending = null;
        },
    };
}

/**
 * Re-read when the app comes back into view, or when anything signals that what needs the person
 * may have changed (a received push, an item they resolved — `requestAttentionRefresh`). A burst
 * reads once. Returns the unsubscribe.
 */
export function subscribeAppRefresh(
    refresh: () => void,
    env: RefreshEnvironment = defaultRefreshEnvironment(),
): () => void {
    const coalesced = createCoalescer(refresh, REFRESH_COALESCE_MS, env);
    const offApp = watchAppRefresh(coalesced.request, env);
    const offSignal = onAttentionRefresh((immediate) => {
        if (immediate) {
            coalesced.cancel();
            refresh();
        } else {
            coalesced.request();
        }
    });
    return () => {
        offApp();
        offSignal();
        coalesced.cancel();
    };
}

/**
 * A short poll that belongs to something the person is waiting on (an open conversation, a request
 * they just answered). It ticks every `ms`, but skips every tick while the app cannot be seen.
 * Returns the stop function.
 */
export function startVisibleInterval(
    fn: () => void,
    ms: number,
    env: RefreshEnvironment = defaultRefreshEnvironment(),
): () => void {
    const handle = env.setInterval(() => {
        if (appVisible(env)) fn();
    }, ms);
    return () => env.clearInterval(handle);
}
