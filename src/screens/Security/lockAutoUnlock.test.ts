/**
 * The lock screen's automatic unlock starts only once the app is in front. A browser tab opened in
 * the background counts as the background, and an unlock started there is refused at once, which
 * used to show "Something went wrong" before the person had seen the page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startUnlockWhenInFront, type AppStateLike } from './lockAutoUnlock';

function fakeAppState(initial: string) {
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

/** The lock screen's start before this rule: a plain timer, whatever the app state. */
function startRegardless(_appState: AppStateLike, unlock: () => void, delayMs = 500): () => void {
    const timer = setTimeout(unlock, delayMs);
    return () => clearTimeout(timer);
}

/** An unlock refused while the app is in the background, as withBiometricAction refuses it. */
function scenario(start: typeof startUnlockWhenInFront) {
    const { appState, move } = fakeAppState('background');
    const attempts: string[] = [];
    start(appState, () => { attempts.push(appState.currentState === 'background' ? 'refused' : 'asked'); });
    vi.advanceTimersByTime(2000);
    move('active');
    vi.advanceTimersByTime(600);
    return attempts;
}

describe('lock screen automatic unlock', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('asks after a short delay when the app is already in front', () => {
        const { appState } = fakeAppState('active');
        const unlock = vi.fn();
        startUnlockWhenInFront(appState, unlock);
        vi.advanceTimersByTime(499);
        expect(unlock).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(unlock).toHaveBeenCalledTimes(1);
    });

    it('in the background, waits and asks once the app comes to the front', () => {
        expect(scenario(startUnlockWhenInFront)).toEqual(['asked']);
    });

    it('ignores other changes while it waits, and asks only once', () => {
        const { appState, move, listenerCount } = fakeAppState('background');
        const unlock = vi.fn();
        startUnlockWhenInFront(appState, unlock);
        move('inactive');
        vi.advanceTimersByTime(1000);
        expect(unlock).not.toHaveBeenCalled();
        move('active');
        move('background');
        move('active');
        vi.advanceTimersByTime(1000);
        expect(unlock).toHaveBeenCalledTimes(1);
        expect(listenerCount()).toBe(0);
    });

    it('a cancelled start never asks, waiting or scheduled', () => {
        const waiting = fakeAppState('background');
        const a = vi.fn();
        const cancelA = startUnlockWhenInFront(waiting.appState, a);
        cancelA();
        waiting.move('active');
        const scheduled = fakeAppState('active');
        const b = vi.fn();
        const cancelB = startUnlockWhenInFront(scheduled.appState, b);
        cancelB();
        vi.advanceTimersByTime(1000);
        expect(a).not.toHaveBeenCalled();
        expect(b).not.toHaveBeenCalled();
        expect(waiting.listenerCount()).toBe(0);
    });

    it('RED: the old start asked from the background and was refused', () => {
        expect(scenario(startRegardless)).toEqual(['refused']);
    });

    it('the lock screen starts its automatic unlock through this rule and treats a background refusal as no error', () => {
        const screen = readFileSync(resolve(__dirname, 'WalletLockScreen.tsx'), 'utf8');
        expect(screen).toMatch(/pendingAutoUnlock\.current = startUnlockWhenInFront\(AppState, \(\) => \{ void authenticate\(\); \}\);\s*return \(\) => \{/);
        expect(screen).toMatch(/err instanceof BiometricSessionRequiredError && AppState\.currentState === 'background'\)\s*\{[\s\S]{0,300}startUnlockWhenInFront/);
        expect(screen).not.toMatch(/setTimeout\(\(\) => \{\s*authenticate\(\);\s*\}, 500\)/);
    });
});
