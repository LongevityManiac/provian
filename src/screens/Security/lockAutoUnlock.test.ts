/**
 * The lock screen's automatic unlock starts only while the app is active. A browser tab opened in
 * the background counts as the background, and an unlock started there is refused at once, which
 * used to show "Something went wrong" before the person had seen the page. An inactive or unknown
 * state waits too, and the state is checked again when the delay ends.
 *
 * The RED controls run the module's own source with the old rules put back (it scheduled for any
 * state but 'background' and never looked again when the delay ended), so they exercise the real
 * code, not a copy of it. The screen's use of these (a tap cancels the waiting start; a refusal is
 * "not in front" only when the attempt saw the background) is executed in
 * walletLockRemoveFromBrowser.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import * as real from './lockAutoUnlock';
import type { AppStateLike } from './lockAutoUnlock';

const SOURCE = readFileSync(resolve(__dirname, 'lockAutoUnlock.ts'), 'utf8');

function load(src: string): typeof real {
    const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
    const mod = { exports: {} as typeof real };
    new Function('require', 'module', 'exports', out)(() => ({}), mod, mod.exports);
    return mod.exports;
}
const mutate = (src: string, from: string, to: string) => {
    expect(src.split(from).length - 1, `anchor: ${from}`).toBe(1);
    return src.replace(from, to);
};
/** The old timer: it prompted when the delay ended, whatever the state was by then. */
const withoutRecheck = (src: string) => mutate(src, "if (appState.currentState !== 'active') { wait(); return; }", '');
const NO_RECHECK = load(withoutRecheck(SOURCE));
/** Both old rules: any state but 'background' scheduled the prompt, and nothing looked again. */
const OLD_START = load(withoutRecheck(mutate(SOURCE, "if (appState.currentState === 'active') schedule();", "if (appState.currentState !== 'background') schedule();")));

function fakeAppState(initial: string | null) {
    const listeners = new Set<(state: string) => void>();
    const appState = {
        currentState: initial,
        addEventListener(_type: 'change', listener: (state: string) => void) {
            listeners.add(listener);
            return { remove: () => { listeners.delete(listener); } };
        },
    };
    const move = (state: string) => { appState.currentState = state; for (const l of [...listeners]) l(state); };
    return { appState: appState as AppStateLike, move, listenerCount: () => listeners.size };
}

/** What the unlock would meet: asked while active, refused otherwise (as withBiometricAction refuses). */
function run(start: typeof real.startUnlockWhenInFront, initial: string | null, steps: (move: (s: string) => void) => void) {
    const { appState, move, listenerCount } = fakeAppState(initial);
    const attempts: string[] = [];
    start(appState, () => { attempts.push(appState.currentState === 'active' ? 'asked' : `prompted while ${appState.currentState}`); });
    steps(move);
    return { attempts, listenerCount };
}

describe('lock screen automatic unlock', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('asks after a short delay when the app is already active', () => {
        const { appState } = fakeAppState('active');
        const unlock = vi.fn();
        real.startUnlockWhenInFront(appState, unlock);
        vi.advanceTimersByTime(499);
        expect(unlock).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(unlock).toHaveBeenCalledTimes(1);
    });

    const fromBackground = (move: (s: string) => void) => { vi.advanceTimersByTime(2000); move('active'); vi.advanceTimersByTime(600); };
    const fromInactive = (move: (s: string) => void) => { vi.advanceTimersByTime(2000); move('active'); vi.advanceTimersByTime(600); };
    const leavesDuringDelay = (move: (s: string) => void) => { vi.advanceTimersByTime(200); move('background'); vi.advanceTimersByTime(2000); move('active'); vi.advanceTimersByTime(600); };

    it('in the background, waits and asks once the app is active', () => {
        expect(run(real.startUnlockWhenInFront, 'background', fromBackground).attempts).toEqual(['asked']);
    });

    it('inactive or not yet known at the start, waits for active instead of prompting', () => {
        expect(run(real.startUnlockWhenInFront, 'inactive', fromInactive).attempts).toEqual(['asked']);
        expect(run(real.startUnlockWhenInFront, null, fromInactive).attempts).toEqual(['asked']);
        expect(run(real.startUnlockWhenInFront, 'unknown', fromInactive).attempts).toEqual(['asked']);
    });

    it('RED: the old start prompted while inactive', () => {
        expect(run(OLD_START.startUnlockWhenInFront, 'inactive', fromInactive).attempts).toEqual(['prompted while inactive']);
    });

    it('an app that leaves the front during the delay is not prompted; it is asked once when back', () => {
        const r = run(real.startUnlockWhenInFront, 'active', leavesDuringDelay);
        expect(r.attempts).toEqual(['asked']);
        expect(r.listenerCount()).toBe(0);
    });

    it('RED: without the check when the delay ends, it prompts in the background', () => {
        expect(run(NO_RECHECK.startUnlockWhenInFront, 'active', leavesDuringDelay).attempts).toEqual(['prompted while background']);
    });

    it('ignores other changes while it waits, and asks only once', () => {
        const { appState, move, listenerCount } = fakeAppState('background');
        const unlock = vi.fn();
        real.startUnlockWhenInFront(appState, unlock);
        move('inactive');
        vi.advanceTimersByTime(1000);
        expect(unlock).not.toHaveBeenCalled();
        move('active');
        move('background');
        move('active');
        vi.advanceTimersByTime(1000);
        expect(unlock).toHaveBeenCalledTimes(1);
        move('background');
        move('active');
        vi.advanceTimersByTime(1000);
        expect(unlock).toHaveBeenCalledTimes(1);
        expect(listenerCount()).toBe(0);
    });

    it('a cancelled start never asks, waiting, scheduled, or waiting again after a delay', () => {
        const waiting = fakeAppState('background');
        const a = vi.fn();
        const cancelA = real.startUnlockWhenInFront(waiting.appState, a);
        cancelA();
        waiting.move('active');
        const scheduled = fakeAppState('active');
        const b = vi.fn();
        const cancelB = real.startUnlockWhenInFront(scheduled.appState, b);
        cancelB();
        const rewaiting = fakeAppState('active');
        const c = vi.fn();
        const cancelC = real.startUnlockWhenInFront(rewaiting.appState, c);
        rewaiting.move('background');
        vi.advanceTimersByTime(1000);
        cancelC();
        rewaiting.move('active');
        vi.advanceTimersByTime(1000);
        expect(a).not.toHaveBeenCalled();
        expect(b).not.toHaveBeenCalled();
        expect(c).not.toHaveBeenCalled();
        expect(waiting.listenerCount()).toBe(0);
        expect(rewaiting.listenerCount()).toBe(0);
    });
});

describe('one unlock attempt and the background', () => {
    it('sees a background during the attempt even when the app is active again by the end', () => {
        const { appState, move, listenerCount } = fakeAppState('active');
        const watch = real.watchAttemptForBackground(appState);
        expect(watch.wentBackground()).toBe(false);
        move('inactive'); // Face ID itself
        expect(watch.wentBackground()).toBe(false);
        move('background');
        move('active');
        expect(watch.wentBackground()).toBe(true);
        watch.stop();
        expect(listenerCount()).toBe(0);
    });

    it('an attempt started in the background counts', () => {
        expect(real.watchAttemptForBackground(fakeAppState('background').appState).wentBackground()).toBe(true);
    });
});
