import { describe, it, expect } from 'vitest';
import { NavigationGate, PATH_VERDICT_WAIT_MS, THREAD_LEAVE_WAIT_MS, pathOfUrl, effectOfWatcherMessage, isAuthUrl, keyboardCounts, navigationMayRevive, stepForKeyboard, stepForNavigation } from '../chatScreenSignals';

describe('isAuthUrl: a provider sign-in page is not its chat surface', () => {
    it.each([
        'https://auth.openai.com/log-in',
        'https://chatgpt.com/auth/login',
        'https://claude.ai/login',
        'https://claude.ai/magic-link#abc',
        'https://grok.com/sign-in',
        'https://accounts.x.ai/sign-in',
        'https://x.com/i/oauth2/authorize?client_id=x',
        'https://x.com/i/flow/login',
        'https://accounts.google.com/v3/signin/identifier',
        'https://appleid.apple.com/auth/authorize',
        'https://www.perplexity.ai/auth/signin',
    ])('sign-in: %s', url => expect(isAuthUrl(url)).toBe(true));

    it.each([
        'https://chatgpt.com/',
        'https://chatgpt.com/c/6b0850e7-8ffc-83e9-aad5-2fe47b368e08',
        'https://claude.ai/new',
        'https://claude.ai/chat/489bc9d4-4d93-4919-ac71-9571ace13324',
        'https://grok.com/c/0b1c2d3e',
        'https://x.com/i/grok',
        'https://gemini.google.com/app/5becdb079ec37ffb',
        'https://www.perplexity.ai/session/abc',
        'https://venice.ai/chat/agent/Lr4lQG6',
        'https://chatgpt.com/c/authority-of-the-author',
    ])('chat surface: %s', url => expect(isAuthUrl(url)).toBe(false));
});

describe('keyboardCounts', () => {
    it('counts on a chat page with no sign-in form', () => {
        expect(keyboardCounts({ url: 'https://claude.ai/new', authFormVisible: false })).toBe(true);
    });
    it('does not count over a visible sign-in form, even on the chat host', () => {
        expect(keyboardCounts({ url: 'https://chatgpt.com/', authFormVisible: true })).toBe(false);
    });
    it('does not count on a sign-in page', () => {
        expect(keyboardCounts({ url: 'https://claude.ai/login', authFormVisible: false })).toBe(false);
    });
});

describe('navigationMayRevive: only the app in the foreground', () => {
    it.each([['active', true], ['background', false], ['inactive', false], [null, false], [undefined, false]] as const)('%s', (state, expected) => {
        expect(navigationMayRevive(state)).toBe(expected);
    });
});

describe('screen gates: what each event does to the session', () => {
    const ctx = { provider: 'claude', sessionId: 'x', boundaryMode: 'url_session_id' as const, timestampGapMs: null };

    it('a new turn on screen is an input event and hides the restore offer', () => {
        expect(effectOfWatcherMessage({ t: 'turns_added', provider: 'claude', n: 1 }, 'active', 5)).toEqual({ step: { t: 'input_event', ts: 5 }, hideRestoreVoice: true });
    });
    it('RED control: a new turn while the app is in the background is not engagement', () => {
        expect(effectOfWatcherMessage({ t: 'turns_added', provider: 'claude', n: 1 }, 'background', 5).step).toBeNull();
        expect(effectOfWatcherMessage({ t: 'turns_added', provider: 'claude', n: 1 }, 'inactive', 5).step).toBeNull();
    });
    it('a sign-in form message only sets the flag; a verdict is forwarded', () => {
        expect(effectOfWatcherMessage({ t: 'auth_page', provider: 'claude', visible: true }, 'active', 5)).toEqual({ step: null, authFormVisible: true, hideRestoreVoice: false });
        const v = { t: 'marker_health' as const, provider: 'claude', matched: false, candidate: -1, counts: [0], account: 'signed_in' as const };
        expect(effectOfWatcherMessage(v, 'active', 5)).toEqual({ step: null, markerVerdict: v, hideRestoreVoice: false });
    });

    it('keyboard: counts on a chat page in the foreground', () => {
        expect(stepForKeyboard({ url: 'https://claude.ai/new', authFormVisible: false, appState: 'active' }, 7)).toEqual({ t: 'input_event', ts: 7 });
    });
    it('RED control: keyboard over a sign-in form, on a sign-in page, or in the background is not a chat', () => {
        expect(stepForKeyboard({ url: 'https://claude.ai/new', authFormVisible: true, appState: 'active' }, 7)).toBeNull();
        expect(stepForKeyboard({ url: 'https://claude.ai/login', authFormVisible: false, appState: 'active' }, 7)).toBeNull();
        expect(stepForKeyboard({ url: 'https://claude.ai/new', authFormVisible: false, appState: 'background' }, 7)).toBeNull();
    });

    it('navigation in the foreground reports what is on screen', () => {
        expect(stepForNavigation(ctx, 'active', 9)).toEqual({ t: 'foreground_changed', ts: 9, providerContext: ctx });
    });
    it('RED control: navigation while backgrounded never revives a session', () => {
        expect(stepForNavigation(ctx, 'background', 9)).toBeNull();
        expect(stepForNavigation(ctx, 'inactive', 9)).toBeNull();
    });
});

describe('NavigationGate: a thread id is adopted only for a chat being created', () => {
    const fresh = { provider: 'chatgpt', sessionId: null, boundaryMode: 'url_session_id' as const, timestampGapMs: null };
    const thread = { ...fresh, sessionId: 'abc' };
    function gate() {
        const steps: unknown[] = [];
        const timers: Array<() => void> = [];
        const g = new NavigationGate({
            step: i => steps.push(i),
            setTimer: fn => { timers.push(fn); return timers.length; },
            clearTimer: () => {},
        });
        return { g, steps, fire: () => timers.splice(0).forEach(f => f()) };
    }

    it('holds a fresh-to-thread move until the page says it created the thread', () => {
        const { g, steps } = gate();
        g.navigate(fresh, '/', 1);
        g.navigate(thread, '/c/abc', 2);
        expect(steps).toHaveLength(1);
        g.verdict('/c/abc', true);
        expect(steps[1]).toEqual({ t: 'foreground_changed', ts: 2, providerContext: { ...thread, continuesFreshChat: true } });
    });

    it('a verdict that arrives before the navigation is used', () => {
        const { g, steps } = gate();
        g.navigate(fresh, '/', 1);
        g.verdict('/c/abc', true);
        g.navigate(thread, '/c/abc', 2);
        expect(steps[1]).toMatchObject({ providerContext: { continuesFreshChat: true } });
    });

    it('RED control: "opened an existing thread" is passed on as not created', () => {
        const { g, steps } = gate();
        g.navigate(fresh, '/', 1);
        g.navigate(thread, '/c/abc', 2);
        g.verdict('/c/abc', false);
        expect(steps[1]).toMatchObject({ providerContext: { continuesFreshChat: false } });
    });

    it(`RED control: no verdict within ${PATH_VERDICT_WAIT_MS} ms means not created`, () => {
        const { g, steps, fire } = gate();
        g.navigate(fresh, '/', 1);
        g.navigate(thread, '/c/abc', 2);
        fire();
        expect(steps[1]).toMatchObject({ ts: 2, providerContext: { continuesFreshChat: false } });
    });

    it('a repeat of the held move does not release it', () => {
        const { g, steps } = gate();
        g.navigate(fresh, '/', 1);
        g.navigate(thread, '/c/abc', 2);
        g.navigate(thread, '/c/abc', 3);
        g.navigate(thread, '/c/abc', 4);
        expect(steps).toHaveLength(1);
        g.verdict('/c/abc', true);
        expect(steps).toHaveLength(2);
        expect(steps[1]).toMatchObject({ ts: 2, providerContext: { continuesFreshChat: true } });
    });

    it('anything else during a hold queues behind it, in order', () => {
        const { g, steps } = gate();
        g.navigate(fresh, '/', 1);
        g.navigate(thread, '/c/abc', 2);
        g.navigate(null, '/', 3);
        expect(steps).toHaveLength(1);
        g.verdict('/c/abc', true);
        expect(steps.map(s => (s as { ts: number }).ts)).toEqual([1, 2, 3]);
        expect(steps[1]).toMatchObject({ providerContext: { continuesFreshChat: true } });
        expect(steps[2]).toMatchObject({ providerContext: null });
    });

    it('a chat renamed while the app was away is still recognised on return', () => {
        const { g, steps } = gate();
        g.navigate(fresh, '/', 1);
        g.navigate(null, '/', 2);            // app leaves the screen
        g.verdict('/c/abc', true);           // the page renamed the fresh chat meanwhile
        g.navigate(thread, '/c/abc', 3);     // the replay when the app comes back
        expect(steps[2]).toEqual({ t: 'foreground_changed', ts: 3, providerContext: { ...thread, continuesFreshChat: true } });
    });

    it('RED control: on return with no verdict, the replay is held and then not created', () => {
        const { g, steps, fire } = gate();
        g.navigate(fresh, '/', 1);
        g.navigate(null, '/', 2);
        g.navigate(thread, '/c/abc', 3);
        expect(steps).toHaveLength(2);
        fire();
        expect(steps[2]).toMatchObject({ providerContext: { continuesFreshChat: false } });
    });

    it('RED control: held move, then background, then the return replay all reach the machine', () => {
        const { g, steps } = gate();
        g.navigate(fresh, '/', 1);
        g.navigate(thread, '/c/abc', 2);    // held
        g.navigate(null, '/', 3);           // app leaves
        g.navigate(thread, '/c/abc', 4);    // app returns: the replay
        g.verdict('/c/abc', true);
        expect(steps.map(s => (s as { ts: number }).ts)).toEqual([1, 2, 3, 4]);
        expect(steps[3]).toMatchObject({ providerContext: { sessionId: 'abc' } });
    });

    it('release() on close lets nothing stay held', () => {
        const { g, steps } = gate();
        g.navigate(fresh, '/', 1);
        g.navigate(thread, '/c/abc', 2);
        g.navigate(null, '/', 3);
        g.release();
        expect(steps).toHaveLength(3);
    });

    it('pathOfUrl matches location.pathname', () => {
        expect(pathOfUrl('https://chatgpt.com/c/abc?x=1#y')).toBe('/c/abc');
        expect(pathOfUrl('https://chatgpt.com')).toBe('/');
    });
});

describe('NavigationGate: a page that moves off its thread while the conversation stays on screen has not left it', () => {
    const fresh = { provider: 'gemini', sessionId: null, boundaryMode: 'url_session_id' as const, timestampGapMs: null };
    const thread = { ...fresh, sessionId: 'cf43e6dec64309fc' };
    const other = { ...fresh, sessionId: '0123456789abcdef' };
    function gate() {
        const steps: Array<{ providerContext?: { sessionId: string | null } | null; ts?: number }> = [];
        const timers: Array<() => void> = [];
        const g = new NavigationGate({
            step: i => steps.push(i as never),
            setTimer: fn => { timers.push(fn); return timers.length; },
            clearTimer: () => {},
        });
        return { g, steps, timers, fire: () => timers.splice(0).forEach(f => f()) };
    }
    const toFresh = (steps: Array<{ providerContext?: { sessionId: string | null } | null }>) =>
        steps.filter(st => st.providerContext && st.providerContext.sessionId === null).length;

    it('the page says the conversation stayed: the session is told nothing, and later repeats of that page change nothing', () => {
        const { g, steps, timers } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.verdict('/app', false, true);
        g.navigate(fresh, '/app', 3);
        expect(timers).toHaveLength(1);
        g.navigate(thread, '/app/cf43e6dec64309fc', 4);
        expect(toFresh(steps)).toBe(0);
    });

    it('the page comes back to that thread before it says: the session is told nothing, even once the wait runs out', () => {
        const { g, steps, timers, fire } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.navigate(thread, '/app/cf43e6dec64309fc', 3);
        expect(timers).toHaveLength(1);
        fire();
        g.verdict('/app', false, false);
        expect(toFresh(steps)).toBe(0);
    });

    it('RED control: after coming back, a later real new chat on that same fresh page still leaves the thread', () => {
        const { g, steps, timers } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.navigate(thread, '/app/cf43e6dec64309fc', 3);
        g.navigate(fresh, '/app', 4);
        expect(timers).toHaveLength(2);
        g.verdict('/app', false, false);
        expect(steps.at(-1)).toMatchObject({ ts: 4, providerContext: fresh });
    });

    it('RED control: the page says the conversation is gone (a new chat): leaving the thread, at the time it moved', () => {
        const { g, steps } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.verdict('/app', false, false);
        expect(steps.at(-1)).toEqual({ t: 'foreground_changed', ts: 2, providerContext: fresh });
    });

    it(`RED control: no word within ${THREAD_LEAVE_WAIT_MS} ms means leaving the thread`, () => {
        const { g, steps, fire } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        fire();
        expect(steps.at(-1)).toMatchObject({ ts: 2, providerContext: fresh });
    });

    it('RED control: a "kept" word about that page from before the move is not taken as the answer; the real one is', () => {
        const { g, steps, timers } = gate();
        g.verdict('/app', false, true);
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        expect(timers).toHaveLength(1);
        g.verdict('/app', false, false);
        expect(steps.at(-1)).toMatchObject({ ts: 2, providerContext: fresh });
    });

    it('RED control: from a kept page, another thread is a new conversation', () => {
        const { g, steps } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.verdict('/app', false, true);
        g.navigate(other, '/app/0123456789abcdef', 3);
        expect(steps.at(-1)).toMatchObject({ ts: 3, providerContext: other });
    });

    it('a kept page, then the app goes to the background and back to it: still the same conversation', () => {
        const { g, steps, timers } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.verdict('/app', false, true);
        g.navigate(null, '/app', 3);
        g.navigate(fresh, '/app', 4);
        expect(timers).toHaveLength(1);
        expect(toFresh(steps)).toBe(0);
    });

    it('RED control: kept, then another thread, then a new chat on that same fresh page: leaving that other thread', () => {
        const { g, steps } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.verdict('/app', false, true);
        g.navigate(other, '/app/0123456789abcdef', 3);
        g.navigate(fresh, '/app', 4);
        g.verdict('/app', false, false);
        expect(steps.at(-1)).toMatchObject({ ts: 4, providerContext: fresh });
    });

    it('RED control: the page\'s "created" word about the thread it bounced back to is not used later for that thread', () => {
        const { g, steps, timers } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.verdict('/app', false, true);
        g.navigate(thread, '/app/cf43e6dec64309fc', 3);
        g.verdict('/app/cf43e6dec64309fc', true, false);
        // A new chat, then back to the old thread.
        g.navigate(fresh, '/app', 4);
        g.verdict('/app', false, false);
        g.navigate(thread, '/app/cf43e6dec64309fc', 5);
        expect(timers).toHaveLength(3);
        g.verdict('/app/cf43e6dec64309fc', false, false);
        expect(steps.at(-1)).toMatchObject({ ts: 5, providerContext: { sessionId: 'cf43e6dec64309fc', continuesFreshChat: false } });
    });

    it('engagement while a move off the thread is held lands after it: in the new chat when the thread is left', () => {
        const { g, steps } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.input({ t: 'input_event', ts: 3 });
        expect(steps).toHaveLength(1);
        g.verdict('/app', false, false);
        expect(steps.slice(1)).toEqual([
            { t: 'foreground_changed', ts: 2, providerContext: fresh },
            { t: 'input_event', ts: 3 },
        ]);
    });

    it('engagement while a move is held, the conversation kept: it reaches the machine, still in that conversation', () => {
        const { g, steps } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.input({ t: 'input_event', ts: 3 });
        g.verdict('/app', false, true);
        expect(steps.slice(1)).toEqual([{ t: 'input_event', ts: 3 }]);
    });

    it('RED control: engagement with nothing held reaches the machine at once', () => {
        const { g, steps } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.input({ t: 'input_event', ts: 2 });
        expect(steps.at(-1)).toEqual({ t: 'input_event', ts: 2 });
    });

    it('a new chat made while the move off the old thread is still held: the page\'s "created" word for it is kept for its turn', () => {
        const claudeFresh = { provider: 'claude', sessionId: null, boundaryMode: 'url_session_id' as const, timestampGapMs: null };
        const t = { ...claudeFresh, sessionId: 'T' };
        const n = { ...claudeFresh, sessionId: 'N' };
        const { g, steps, fire } = gate();
        g.navigate(t, '/chat/T', 1);
        g.navigate(claudeFresh, '/new', 2);
        g.input({ t: 'input_event', ts: 3 });
        g.navigate(n, '/chat/N', 4);
        g.verdict('/chat/N', true, false);
        fire();
        expect(steps.slice(1)).toEqual([
            { t: 'foreground_changed', ts: 2, providerContext: claudeFresh },
            { t: 'input_event', ts: 3 },
            { t: 'foreground_changed', ts: 4, providerContext: { ...n, continuesFreshChat: true } },
        ]);
    });

    it('RED control: a "created" word that came before its move, for a move that needs none, is not used later for that thread', () => {
        const { g, steps, timers } = gate();
        g.navigate(thread, '/app/cf43e6dec64309fc', 1);
        g.navigate(fresh, '/app', 2);
        g.verdict('/app', false, true);
        // The page's word on its bounce back reaches the gate before the move itself.
        g.verdict('/app/cf43e6dec64309fc', true, false);
        g.navigate(thread, '/app/cf43e6dec64309fc', 3);
        // A new chat, then back to the old thread.
        g.navigate(fresh, '/app', 4);
        g.verdict('/app', false, false);
        g.navigate(thread, '/app/cf43e6dec64309fc', 5);
        expect(timers).toHaveLength(3);
        g.verdict('/app/cf43e6dec64309fc', false, false);
        expect(steps.at(-1)).toMatchObject({ ts: 5, providerContext: { sessionId: 'cf43e6dec64309fc', continuesFreshChat: false } });
    });
});

