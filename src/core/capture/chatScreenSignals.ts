/**
 * The chat screen's rules for which signals count, kept pure so they can be tested.
 *
 * - Signing in to a provider is not a chat. A sign-in page (its own host, or a sign-in path on
 *   the provider's host) is not the provider's chat surface, and the keyboard does not count
 *   while a sign-in form is on screen.
 * - Only the app coming back to the foreground revives a session. A page navigation that fires
 *   while the app is in the background (Android delivers them) records the URL but does not
 *   tell the session the chat is on screen.
 */

import type { MachineInput, ProviderContext } from './MobileSessionStateMachine';
import { PAGE_KEEP_SETTLE_MS, type TurnWatcherMessage } from './turnMarkers';

const AUTH_HOSTS: readonly RegExp[] = [
    /^auth\.openai\.com$/,
    /^auth0\.openai\.com$/,
    /^accounts\.x\.ai$/,
    /^accounts\.google\.com$/,
    /^appleid\.apple\.com$/,
    /^login\.[a-z0-9.-]+$/,
    /^auth\.[a-z0-9.-]+$/,
];

const AUTH_PATH = /^\/(?:auth|login|log-in|signin|sign-in|signup|sign-up|oauth|oauth2|magic-link|verify|i\/flow\/login|i\/oauth2|i\/jf\/onboarding)(?:[/?#]|$)/i;

/** True for a provider sign-in page: never the provider's chat surface. */
export function isAuthUrl(url: string): boolean {
    const m = /^https?:\/\/([^/?#:]+)(?::\d+)?([^?#]*)/i.exec(url);
    if (!m) return false;
    const host = m[1].toLowerCase();
    const path = m[2] || '/';
    if (AUTH_HOSTS.some(re => re.test(host))) return true;
    return AUTH_PATH.test(path);
}

/** Whether a keyboard open is engagement: not on a sign-in page or over a sign-in form. */
export function keyboardCounts(input: { url: string | null; authFormVisible: boolean }): boolean {
    if (input.authFormVisible) return false;
    if (input.url && isAuthUrl(input.url)) return false;
    return true;
}

/** The path part of a URL, as the page's `location.pathname` reports it. */
export function pathOfUrl(url: string): string {
    const m = /^https?:\/\/[^/?#]+([^?#]*)/i.exec(url);
    return m && m[1] ? m[1] : '/';
}

/** Whether a WebView navigation may tell the session the chat is on screen. */
export function navigationMayRevive(appState: string | null | undefined): boolean {
    return appState === 'active';
}

// --- what each screen event does to the session, as pure decisions -----------------------------


export interface WatcherMessageEffect {
    /** Feed the session machine. */
    step: MachineInput | null;
    /** New value of "a sign-in form is on screen", if the message says. */
    authFormVisible?: boolean;
    /** A marker verdict to forward to the relay. */
    markerVerdict?: Extract<TurnWatcherMessage, { t: 'marker_health' }>;
    /** The page's verdict on a path change: did it create that thread or open an existing one. */
    pathVerdict?: { path: string; created: boolean; kept: boolean };
    /** Engagement on screen: the "turn the microphone back on" offer is no longer needed. */
    hideRestoreVoice: boolean;
}

/** A new turn is engagement only while the app is on screen. */
export function effectOfWatcherMessage(
    msg: TurnWatcherMessage,
    appState: string | null | undefined,
    now: number,
): WatcherMessageEffect {
    if (msg.t === 'turns_added') {
        if (appState !== 'active') return { step: null, hideRestoreVoice: false };
        return { step: { t: 'input_event', ts: now }, hideRestoreVoice: true };
    }
    if (msg.t === 'auth_page') return { step: null, authFormVisible: msg.visible, hideRestoreVoice: false };
    if (msg.t === 'path_change') return { step: null, pathVerdict: { path: msg.path, created: msg.created, kept: msg.kept }, hideRestoreVoice: false };
    return { step: null, markerVerdict: msg, hideRestoreVoice: false };
}

/** A keyboard open is engagement only on a chat page with no sign-in form, app on screen. */
export function stepForKeyboard(
    input: { url: string | null; authFormVisible: boolean; appState: string | null | undefined },
    now: number,
): MachineInput | null {
    if (input.appState !== 'active') return null;
    if (!keyboardCounts({ url: input.url, authFormVisible: input.authFormVisible })) return null;
    return { t: 'input_event', ts: now };
}

/** A WebView navigation tells the session what is on screen only while the app is on screen. */
export function stepForNavigation(
    providerContext: ProviderContext | null,
    appState: string | null | undefined,
    now: number,
): MachineInput | null {
    if (!navigationMayRevive(appState)) return null;
    return { t: 'foreground_changed', ts: now, providerContext };
}

/** How long a move off a fresh chat waits for the page's verdict before it counts as "opened". */
export const PATH_VERDICT_WAIT_MS = 1_500;
/**
 * How long a move off a thread onto a fresh page waits for the page to say whether the
 * conversation stayed on screen, before it counts as leaving. The page tells once it has settled.
 */
export const THREAD_LEAVE_WAIT_MS = PAGE_KEEP_SETTLE_MS + 1_500;

export interface NavigationGateDeps {
    step: (input: MachineInput) => void;
    setTimer: (fn: () => void, ms: number) => unknown;
    clearTimer: (handle: unknown) => void;
}

interface PathVerdict { created: boolean; kept: boolean }
type Queued =
    | { kind: 'nav'; ctx: ProviderContext | null; path: string; ts: number }
    | { kind: 'input'; input: MachineInput };
/** How a held move ends: the page's answer is yes or no, or it came back where it was. */
type Outcome = 'yes' | 'no' | 'returned';

/**
 * Feeds navigations to the session machine. A move from a fresh chat (no thread id) to a thread
 * on the same provider is held until the page says whether it created that thread or opened an
 * existing one, so the machine adopts the id only for a chat being created. With no verdict in
 * time, it is treated as opening an existing thread (the machine starts a new conversation).
 *
 * - A move from a thread onto a fresh page of the same provider is held until the page says
 *   whether the conversation is still on screen. If it is (the page changed its path, not its
 *   chat), or the page comes back to that thread first, the machine is told nothing: the
 *   conversation goes on. Otherwise, or with no word in time, it is leaving the thread.
 * - Engagement (`input`) that happens while a move is held waits behind it, so it lands in the
 *   conversation it belongs to: the new chat once the old thread is left, the same one if not.
 * - Repeats of the held move (the WebView reports every history call, often several for one
 *   URL) are ignored; anything else that happens while a move is held queues behind it, so the
 *   machine always sees events in order.
 * - A verdict is kept for a page the gate has not dealt with yet: the page can speak before the
 *   WebView reports the move, or while that move waits in the queue. A verdict about the page
 *   the gate last dealt with, with nothing held for it, is about a move already settled and is
 *   dropped, and a kept verdict is used up by the next move to its page, whatever that move is.
 * - A null context (app in the background, or a page that is not the provider's chat) never
 *   erases the last chat page seen, so the replay when the app comes back is judged against the
 *   page the person left, and a verdict that arrived meanwhile still applies.
 */
export class NavigationGate {
    private lastOnScreen: ProviderContext | null = null;
    private pending: { kind: 'create' | 'leave'; ctx: ProviderContext; ts: number; path: string; timer: unknown; from: ProviderContext } | null = null;
    private queue: Queued[] = [];
    private readonly verdicts = new Map<string, PathVerdict>();
    /** The fresh path a kept conversation is showing, while it stays the last chat page seen. */
    private keptOn: string | null = null;
    /** The path of the latest navigation dealt with (a queued one is not yet). */
    private atPath: string | null = null;

    constructor(private readonly deps: NavigationGateDeps) {}

    navigate(ctx: ProviderContext | null, path: string, ts: number): void {
        if (this.pending) {
            const lastNav = this.lastQueuedNav();
            // The page came back to the thread it was leaving before it said: it never left.
            if (this.pending.kind === 'leave' && lastNav === null && ctx && sameConversation(ctx, this.pending.from)) {
                this.atPath = path;
                this.resolve('returned');
                return;
            }
            // A repeat of the latest move (queued, or the held one if nothing is queued) changes
            // nothing; anything else (including coming back after a queued background) queues.
            const latest = lastNav !== null ? lastNav.ctx : this.pending.ctx;
            if (ctx && latest && sameConversation(ctx, latest)) return;
            this.queue.push({ kind: 'nav', ctx, path, ts });
            return;
        }
        this.process(ctx, path, ts);
    }

    /** Engagement for the session machine: in order behind a held move, else at once. */
    input(step: MachineInput): void {
        if (this.pending) this.queue.push({ kind: 'input', input: step });
        else this.deps.step(step);
    }

    /** The page's verdict on a path change. */
    verdict(path: string, created: boolean, kept = false): void {
        if (this.pending && this.pending.path === path) {
            this.resolve((this.pending.kind === 'create' ? created : kept) ? 'yes' : 'no');
            return;
        }
        this.verdicts.clear();
        // About the page already reported, with nothing held for it: a move already settled.
        if (path === this.atPath) return;
        // The verdict can arrive before the navigation event; keep it for that path.
        this.verdicts.set(path, { created, kept });
    }

    /** Anything held is released now as "not created" or "left" (screen closing). */
    release(): void {
        while (this.pending) this.resolve('no');
    }

    private lastQueuedNav(): Extract<Queued, { kind: 'nav' }> | null {
        for (let i = this.queue.length - 1; i >= 0; i--) {
            const q = this.queue[i];
            if (q.kind === 'nav') return q;
        }
        return null;
    }

    private process(ctx: ProviderContext | null, path: string, ts: number): void {
        this.atPath = path;
        // A word kept for this page is used up by this move, whatever the move turns out to be.
        const known = this.verdicts.get(path);
        this.verdicts.delete(path);
        const prev = this.lastOnScreen;
        const sameChatScreen = ctx !== null && prev !== null
            && ctx.boundaryMode === 'url_session_id'
            && prev.provider === ctx.provider;
        if (ctx !== null && prev !== null && sameChatScreen && prev.sessionId !== null && ctx.sessionId === null) {
            // Still the fresh page a kept conversation is showing: nothing has changed.
            if (this.keptOn === path) return;
            // The page tells only after the move; a word kept from before (used up above) is about another one.
            const timer = this.deps.setTimer(() => this.resolve('no'), THREAD_LEAVE_WAIT_MS);
            this.pending = { kind: 'leave', ctx, ts, path, timer, from: prev };
            return;
        }
        if (ctx === null || prev === null || !sameChatScreen || prev.sessionId !== null || ctx.sessionId === null) {
            this.forward(ctx, ts);
            return;
        }
        if (known !== undefined) {
            this.forward({ ...ctx, continuesFreshChat: known.created }, ts);
            return;
        }
        const timer = this.deps.setTimer(() => this.resolve('no'), PATH_VERDICT_WAIT_MS);
        this.pending = { kind: 'create', ctx, ts, path, timer, from: prev };
    }

    private resolve(outcome: Outcome): void {
        const p = this.pending;
        if (!p) return;
        this.pending = null;
        this.deps.clearTimer(p.timer);
        if (p.kind === 'create') this.forward({ ...p.ctx, continuesFreshChat: outcome === 'yes' }, p.ts);
        else if (outcome === 'no') this.forward(p.ctx, p.ts);
        // Kept: the conversation is still on screen on this fresh path; the machine is told nothing.
        else if (outcome === 'yes') this.keptOn = p.path;
        // Returned: the page is back on the thread; the machine is told nothing.
        while (!this.pending && this.queue.length > 0) {
            const next = this.queue.shift()!;
            if (next.kind === 'input') this.deps.step(next.input);
            else this.process(next.ctx, next.path, next.ts);
        }
    }

    private forward(ctx: ProviderContext | null, ts: number): void {
        if (ctx) {
            this.lastOnScreen = ctx;
            this.keptOn = null;
        }
        this.deps.step({ t: 'foreground_changed', ts, providerContext: ctx });
    }
}

function sameConversation(a: ProviderContext, b: ProviderContext): boolean {
    return a.provider === b.provider && a.sessionId === b.sessionId;
}
