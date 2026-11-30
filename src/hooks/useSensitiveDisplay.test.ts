/**
 * A sensitive value (recovery phrase, recovery key, one-time secret) that was only shown never
 * touches the clipboard; one that was copied is wiped on its timer, when it is hidden, when the
 * screen loses focus, and on unmount, and only while the clipboard still holds it. While a value
 * is shown the iOS app-switcher snapshot is covered; leaving the value or the screen lifts that
 * cover; the app going to the background drops the shown value.
 *
 * On iOS every clipboard read shows the system "would like to paste" prompt, so hiding a phrase the
 * person never copied must not read the clipboard. The hook runs here for real, under a minimal React
 * harness (refs, state setters, effects and the focus effect, run once, cleanups captured).
 * RED controls (each run once against a mutated hook, recorded in the commit): dropping the
 * clipboard timer's match check wipes a later copy; dropping the release in hide leaves the
 * app-switcher cover on; dropping the background drop keeps the value; not acquiring the
 * app-switcher cover on reveal leaves the snapshot uncovered; dropping the unmount wipe leaves a
 * copied key on the clipboard. Each mutation failed at least one case below.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const clipboard = vi.hoisted(() => ({
    text: '',
    reads: 0,
    getStringAsync: async (): Promise<string> => { clipboard.reads += 1; return clipboard.text; },
    setStringAsync: async (v: string): Promise<boolean> => { clipboard.text = v; return true; },
}));
const harness = vi.hoisted(() => ({
    cleanups: [] as Array<() => void>,
    focusCleanups: [] as Array<() => void>,
}));
const capture = vi.hoisted(() => ({
    blocked: new Set<string>(),
    switcherOn: false,
    switcherEnables: 0,
    switcherBlur: null as number | null,
}));
const rn = vi.hoisted(() => ({
    os: 'ios' as 'ios' | 'android' | 'web',
    listeners: new Set<(s: string) => void>(),
}));

vi.mock('expo-clipboard', () => ({ getStringAsync: () => clipboard.getStringAsync(), setStringAsync: (v: string) => clipboard.setStringAsync(v) }));
vi.mock('expo-screen-capture', () => ({
    preventScreenCaptureAsync: async (key: string) => { capture.blocked.add(key); },
    allowScreenCaptureAsync: async (key: string) => { capture.blocked.delete(key); },
    enableAppSwitcherProtectionAsync: async (blur: number) => { capture.switcherOn = true; capture.switcherEnables += 1; capture.switcherBlur = blur; },
    disableAppSwitcherProtectionAsync: async () => { capture.switcherOn = false; },
}));
vi.mock('react-native', () => ({
    Platform: { get OS() { return rn.os; } },
    AppState: {
        addEventListener: (_: 'change', fn: (s: string) => void) => {
            rn.listeners.add(fn);
            return { remove: () => { rn.listeners.delete(fn); } };
        },
    },
}));
vi.mock('@react-navigation/native', () => ({
    useFocusEffect: (fn: () => (() => void) | void) => { const c = fn(); if (typeof c === 'function') harness.focusCleanups.push(c); },
}));
vi.mock('react', () => ({
    useRef: <T,>(v: T) => ({ current: v }),
    useState: <T,>(v: T) => [v, () => undefined],
    useCallback: <T,>(fn: T) => fn,
    useEffect: (fn: () => (() => void) | void) => { const c = fn(); if (typeof c === 'function') harness.cleanups.push(c); },
}));

import { useSecretScreenProtection, useSensitiveDisplay } from './useSensitiveDisplay';

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const blur = (): void => { for (const c of harness.focusCleanups.splice(0)) c(); };
const unmount = (): void => { blur(); for (const c of harness.cleanups.splice(0)) c(); };
const appState = (s: string): void => { for (const fn of [...rn.listeners]) fn(s); };

beforeEach(() => {
    // A previous case may have left a screen mounted; unmount it so module-level holds reset.
    unmount();
    clipboard.text = 'something the person copied elsewhere';
    clipboard.reads = 0;
    capture.blocked.clear();
    capture.switcherOn = false;
    capture.switcherEnables = 0;
    capture.switcherBlur = null;
    rn.os = 'ios';
    rn.listeners.clear();
    vi.useRealTimers();
});

describe('the clipboard is read only to wipe what was copied', () => {
    it('show, then hide: the clipboard is never read (no paste prompt) and keeps what it had', async () => {
        const h = useSensitiveDisplay({ ttlSeconds: 0, clipboardClearMs: 0 });
        h.reveal('abandon ability able');
        await h.hide();
        expect(clipboard.reads).toBe(0);
        expect(clipboard.text).toBe('something the person copied elsewhere');
    });

    it('show, then leave the screen or unmount: the clipboard is never read', async () => {
        const h = useSensitiveDisplay({ ttlSeconds: 0, clipboardClearMs: 0 });
        h.reveal('abandon ability able');
        unmount();
        await flush();
        expect(clipboard.reads).toBe(0);
    });

    it('copy, then hide: the copied phrase is wiped', async () => {
        const h = useSensitiveDisplay({ ttlSeconds: 0, clipboardClearMs: 0 });
        h.reveal('abandon ability able');
        expect(await h.copyToClipboard()).toBe(true);
        await h.hide();
        expect(clipboard.text).toBe('');
    });

    it('copy, then leave the screen: the copied phrase is wiped, and unmount does not read again', async () => {
        const h = useSensitiveDisplay({ ttlSeconds: 0, clipboardClearMs: 0 });
        h.reveal('abandon ability able');
        await h.copyToClipboard();
        blur();
        await flush();
        expect(clipboard.text).toBe('');
        const reads = clipboard.reads;
        unmount();
        await flush();
        expect(clipboard.reads).toBe(reads);
    });

    it('copy, then unmount: the copied phrase is wiped', async () => {
        const h = useSensitiveDisplay({ ttlSeconds: 0, clipboardClearMs: 0 });
        h.reveal('abandon ability able');
        await h.copyToClipboard();
        for (const c of harness.cleanups.splice(0)) c();
        await flush();
        expect(clipboard.text).toBe('');
    });

    it('copy, then the person copies something else: hiding leaves their new clipboard alone', async () => {
        const h = useSensitiveDisplay({ ttlSeconds: 0, clipboardClearMs: 0 });
        h.reveal('abandon ability able');
        await h.copyToClipboard();
        clipboard.text = 'a later copy';
        await h.hide();
        expect(clipboard.text).toBe('a later copy');
    });
});

describe('the clipboard timer', () => {
    it('wipes the copied secret when it fires', async () => {
        vi.useFakeTimers();
        const h = useSensitiveDisplay({ ttlSeconds: 0, clipboardClearMs: 30_000 });
        h.reveal('0xrecoverykey');
        await h.copyToClipboard();
        expect(clipboard.text).toBe('0xrecoverykey');
        await vi.advanceTimersByTimeAsync(29_999);
        expect(clipboard.text).toBe('0xrecoverykey');
        await vi.advanceTimersByTimeAsync(1);
        expect(clipboard.text).toBe('');
    });

    it('leaves a later copy alone when it fires', async () => {
        vi.useFakeTimers();
        const h = useSensitiveDisplay({ ttlSeconds: 0, clipboardClearMs: 30_000 });
        h.reveal('0xrecoverykey');
        await h.copyToClipboard();
        clipboard.text = 'a later copy';
        await vi.advanceTimersByTimeAsync(30_000);
        expect(clipboard.text).toBe('a later copy');
    });

    it('the ttl hide wipes a still-held copy along with the value', async () => {
        vi.useFakeTimers();
        const onHide = vi.fn();
        const h = useSensitiveDisplay({ ttlSeconds: 10, clipboardClearMs: 600_000, onHide });
        h.reveal('0xrecoverykey');
        await h.copyToClipboard();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(onHide).toHaveBeenCalledTimes(1);
        expect(clipboard.text).toBe('');
        expect(await h.copyToClipboard()).toBe(false);
    });
});

describe('the app-switcher snapshot is covered while a secret is shown', () => {
    it('reveal turns the cover on at full strength; hide turns it off', async () => {
        const h = useSensitiveDisplay({ ttlSeconds: 0 });
        await flush();
        expect(capture.switcherOn).toBe(false);
        h.reveal('abandon ability able');
        await flush();
        expect(capture.switcherOn).toBe(true);
        expect(capture.switcherBlur).toBe(1);
        await h.hide();
        await flush();
        expect(capture.switcherOn).toBe(false);
    });

    it('leaving the screen turns the cover off', async () => {
        const h = useSensitiveDisplay({ ttlSeconds: 0 });
        h.reveal('abandon ability able');
        await flush();
        expect(capture.switcherOn).toBe(true);
        blur();
        await flush();
        expect(capture.switcherOn).toBe(false);
    });

    it('unmounting without a blur turns the cover off', async () => {
        const h = useSensitiveDisplay({ ttlSeconds: 0 });
        h.reveal('abandon ability able');
        await flush();
        for (const c of harness.cleanups.splice(0)) c();
        await flush();
        expect(capture.switcherOn).toBe(false);
    });

    it('a second reveal does not stack a second hold: one hide lifts it', async () => {
        const h = useSensitiveDisplay({ ttlSeconds: 0 });
        h.reveal('one');
        h.reveal('two');
        await h.hide();
        await flush();
        expect(capture.switcherOn).toBe(false);
        expect(capture.switcherEnables).toBe(1);
    });

    it('two screens: the cover stays on until the last one lets go', async () => {
        const a = useSensitiveDisplay({ ttlSeconds: 0 });
        const b = useSensitiveDisplay({ ttlSeconds: 0 });
        a.reveal('one');
        b.reveal('two');
        await a.hide();
        await flush();
        expect(capture.switcherOn).toBe(true);
        await b.hide();
        await flush();
        expect(capture.switcherOn).toBe(false);
    });

    it('screen capture is blocked while the screen is focused and released on blur', async () => {
        useSensitiveDisplay({ ttlSeconds: 0 });
        await flush();
        expect(capture.blocked.size).toBe(1);
        blur();
        await flush();
        expect(capture.blocked.size).toBe(0);
    });

    it('Android: no app-switcher call (FLAG_SECURE from the capture block covers recents)', async () => {
        rn.os = 'android';
        const h = useSensitiveDisplay({ ttlSeconds: 0 });
        h.reveal('abandon ability able');
        await flush();
        expect(capture.switcherEnables).toBe(0);
        expect(capture.blocked.size).toBe(1);
    });
});

describe('going to the background drops the shown secret', () => {
    it('background: the value is dropped, the cover lifts, onHide runs; a deliberate copy stays for its timer', async () => {
        const onHide = vi.fn();
        const h = useSensitiveDisplay({ ttlSeconds: 0, clipboardClearMs: 60_000, onHide });
        h.reveal('abandon ability able');
        await h.copyToClipboard();
        appState('inactive');
        expect(onHide).not.toHaveBeenCalled();
        appState('background');
        await flush();
        expect(onHide).toHaveBeenCalledTimes(1);
        expect(await h.copyToClipboard()).toBe(false);
        expect(capture.switcherOn).toBe(false);
        expect(clipboard.text).toBe('abandon ability able');
    });

    it('a one-time secret that opts out keeps its value through a background trip', async () => {
        const onHide = vi.fn();
        const h = useSensitiveDisplay({ ttlSeconds: 0, hideOnBackground: false, onHide });
        h.reveal('whsec_one_time');
        appState('background');
        await flush();
        expect(onHide).not.toHaveBeenCalled();
        expect(await h.copyToClipboard()).toBe(true);
        expect(capture.switcherOn).toBe(true);
    });

    it('unmount removes the background listener', () => {
        useSensitiveDisplay({ ttlSeconds: 0 });
        expect(rn.listeners.size).toBe(1);
        unmount();
        expect(rn.listeners.size).toBe(0);
    });
});

describe('useSecretScreenProtection (a secret typed in)', () => {
    it('focused: capture blocked and the app-switcher cover on; blur: both lifted', async () => {
        useSecretScreenProtection();
        await flush();
        expect(capture.blocked.size).toBe(1);
        expect(capture.switcherOn).toBe(true);
        blur();
        await flush();
        expect(capture.blocked.size).toBe(0);
        expect(capture.switcherOn).toBe(false);
    });
});
