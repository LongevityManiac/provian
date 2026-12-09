import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestAttentionRefresh } from '../attention/attentionRefresh';
import { REFRESH_COALESCE_MS, subscribeAppRefresh, WEB_REFRESH_INTERVAL_MS, type RefreshEnvironment } from './refreshTriggers';

function environment(web: boolean) {
    let appState = 'active';
    let onAppStateChange: (state: string) => void;
    let onFocus: () => void;
    let onVisibility: () => void;
    const document = {
        visibilityState: 'visible',
        addEventListener: (_type: string, listener: () => void) => { onVisibility = listener; },
        removeEventListener: vi.fn(),
    };
    const env: RefreshEnvironment = {
        web,
        onAppStateChange: (listener) => { onAppStateChange = listener; return () => {}; },
        currentAppState: () => appState,
        document: web ? document : null,
        window: web ? {
            addEventListener: (_type, listener) => { onFocus = listener; },
            removeEventListener: vi.fn(),
        } : null,
        setInterval, clearInterval, setTimeout, clearTimeout,
    };
    return {
        env,
        focus: () => onFocus(),
        visibility: (state: string) => { document.visibilityState = state; onVisibility(); },
        state: (state: string) => { appState = state; onAppStateChange(state); },
    };
}

describe('app refresh cadence', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('keeps no native polling timer and refreshes on foreground and push', () => {
        const app = environment(false);
        const refresh = vi.fn();
        const off = subscribeAppRefresh(refresh, app.env);
        try {
            vi.advanceTimersByTime(WEB_REFRESH_INTERVAL_MS * 2);
            expect(refresh).toHaveBeenCalledTimes(0);
            app.state('background');
            app.state('active');
            requestAttentionRefresh();
            vi.advanceTimersByTime(REFRESH_COALESCE_MS);
            expect(refresh).toHaveBeenCalledTimes(1);
        } finally {
            off();
        }
    });

    it('refreshes a visible web tab every five minutes, coalesces focus, and stops while hidden', () => {
        const app = environment(true);
        const refresh = vi.fn();
        const off = subscribeAppRefresh(refresh, app.env);
        try {
            vi.advanceTimersByTime(WEB_REFRESH_INTERVAL_MS - 1);
            expect(refresh).toHaveBeenCalledTimes(0);
            vi.advanceTimersByTime(1 + REFRESH_COALESCE_MS);
            expect(refresh).toHaveBeenCalledTimes(1);
            app.visibility('hidden');
            vi.advanceTimersByTime(WEB_REFRESH_INTERVAL_MS * 2);
            expect(refresh).toHaveBeenCalledTimes(1);
            app.visibility('visible');
            app.focus();
            vi.advanceTimersByTime(REFRESH_COALESCE_MS);
            expect(refresh).toHaveBeenCalledTimes(2);
        } finally {
            off();
        }
    });

    it('refreshes immediately for an approval push even if a routine refresh is queued', () => {
        const app = environment(false);
        const refresh = vi.fn();
        const off = subscribeAppRefresh(refresh, app.env);
        try {
            requestAttentionRefresh();
            expect(refresh).toHaveBeenCalledTimes(0);
            requestAttentionRefresh(true);
            expect(refresh).toHaveBeenCalledTimes(1);
            vi.advanceTimersByTime(REFRESH_COALESCE_MS);
            expect(refresh).toHaveBeenCalledTimes(1);
        } finally {
            off();
        }
    });
});
