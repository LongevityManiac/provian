/**
 * useSensitiveDisplay - React hook for short-lived secret display.
 *
 * Secret-display screens (recovery phrase, agent recovery key, one-time webhook secret) once
 * showed their secret indefinitely, copied it to a clipboard that was never cleared, and let the
 * OS take screenshots while the secret was on screen. This hook centralises the safe-display
 * lifecycle so every secret-display screen behaves the same way:
 *
 *   1. Screen capture is blocked while the screen is focused (Android's FLAG_SECURE also blanks
 *      the recent-apps preview).
 *   2. While a value is shown, iOS app-switcher protection is on: the system snapshot taken when
 *      the app leaves the foreground is covered, so the secret never appears in the app switcher.
 *   3. When the app goes to the background the shown value is dropped (unless the caller opts
 *      out for a one-time secret it cannot show again; the app-switcher cover still applies).
 *   4. The value auto-hides after `ttlSeconds` (defaults to 60s).
 *   5. Copying to the clipboard schedules a clipboard wipe `clipboardClearMs` after the copy.
 *      Hiding the value, leaving the screen or unmounting it also clears the clipboard at once
 *      if it still contains our secret.
 *
 * Strings cannot be wiped from memory in JS (the engine keeps a reference until GC), so the
 * hook drops the React state holding the secret as soon as it is hidden: on the ttl timer, on
 * blur and on background. `onHide` lets a screen drop any copy of its own at the same moment.
 *
 * The clipboard wipe only fires if the clipboard still matches what we copied - if the user
 * pasted into another app and that app overwrote the clipboard with something else, we don't
 * stomp on it.
 *
 * `useSecretScreenProtection` is the same capture and app-switcher protection for a screen whose
 * secret is typed in (the recovery-phrase import) rather than revealed.
 */

import { useEffect, useRef, useState, useCallback } from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import * as Clipboard from 'expo-clipboard';
import * as ScreenCapture from 'expo-screen-capture';

interface UseSensitiveDisplayOptions {
  /** Initial value to display. Pass null to start hidden. */
  initialValue?: string | null;
  /** Auto-hide after this many seconds (default 60). 0 = never. */
  ttlSeconds?: number;
  /** Wipe clipboard this many ms after a copy (default 60000). */
  clipboardClearMs?: number;
  /**
   * Drop the shown value when the app goes to the background (default true). Only a one-time
   * secret that can never be shown again may pass false; the app-switcher cover still applies.
   */
  hideOnBackground?: boolean;
  /** Called whenever a shown value is dropped (hide, ttl, blur, background). */
  onHide?: () => void;
}

interface UseSensitiveDisplayResult {
  /** The currently displayed value, or null if hidden. */
  value: string | null;
  /** Reveal a new value. Resets the ttl timer. */
  reveal: (newValue: string) => void;
  /** Hide the value immediately and wipe the clipboard if applicable. */
  hide: () => Promise<void>;
  /** Copy the value to clipboard with auto-clear scheduled. */
  copyToClipboard: () => Promise<boolean>;
  /** Whether the value was recently copied (resets when clipboard clears). */
  copied: boolean;
}

/** Strength of the iOS app-switcher cover: full, so no word is legible through it. */
const APP_SWITCHER_BLUR = 1;

let captureKeySeq = 0;
let appSwitcherHolders = 0;

/**
 * Turn on iOS app-switcher protection until the returned release function is called.
 * Reference-counted across screens: protection goes off only when the last holder releases.
 * Android has no separate switch: FLAG_SECURE, set by preventScreenCaptureAsync, already blanks
 * the recent-apps preview.
 */
export function acquireAppSwitcherProtection(): () => void {
  if (Platform.OS !== 'ios') return () => undefined;
  appSwitcherHolders += 1;
  if (appSwitcherHolders === 1) {
    ScreenCapture.enableAppSwitcherProtectionAsync(APP_SWITCHER_BLUR).catch(() => {/* ignore */});
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    appSwitcherHolders -= 1;
    if (appSwitcherHolders === 0) {
      ScreenCapture.disableAppSwitcherProtectionAsync().catch(() => {/* ignore */});
    }
  };
}

/** Block screen capture under a key of its own, so one screen's release never lifts another's block. */
function acquireCaptureBlock(): () => void {
  captureKeySeq += 1;
  const key = `sensitive-display-${captureKeySeq}`;
  ScreenCapture.preventScreenCaptureAsync(key).catch(() => {/* ignore */});
  let released = false;
  return () => {
    if (released) return;
    released = true;
    ScreenCapture.allowScreenCaptureAsync(key).catch(() => {/* ignore */});
  };
}

/**
 * Screen capture blocked and the iOS app-switcher snapshot covered while the calling screen is
 * focused. For a screen where a secret is typed in rather than revealed.
 */
export function useSecretScreenProtection(): void {
  useFocusEffect(
    useCallback(() => {
      const releaseCapture = acquireCaptureBlock();
      const releaseSwitcher = acquireAppSwitcherProtection();
      return () => {
        releaseSwitcher();
        releaseCapture();
      };
    }, []),
  );
}

export function useSensitiveDisplay(
  options: UseSensitiveDisplayOptions = {},
): UseSensitiveDisplayResult {
  const ttlSeconds = options.ttlSeconds ?? 60;
  const clipboardClearMs = options.clipboardClearMs ?? 60_000;
  const hideOnBackground = options.hideOnBackground ?? true;

  const [value, setValue] = useState<string | null>(options.initialValue ?? null);
  const [copied, setCopied] = useState(false);
  const valueRef = useRef<string | null>(value);
  // What this hook last put on the clipboard. Only that is ever wiped, and the clipboard is read
  // only when there is something to wipe: on iOS every read shows the system paste prompt.
  const copiedRef = useRef<string | null>(null);
  const ttlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clipboardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Release for the app-switcher protection held while a value is shown.
  const switcherReleaseRef = useRef<(() => void) | null>(null);
  const onHideRef = useRef<(() => void) | undefined>(options.onHide);
  onHideRef.current = options.onHide;

  // Keep ref in sync so async callbacks see the latest value
  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  /** Drop the shown value and its app-switcher hold. Leaves the clipboard and its timer alone. */
  const dropValue = useCallback(() => {
    clearTimeoutSafe(ttlTimerRef);
    releaseSafe(switcherReleaseRef);
    const wasShown = valueRef.current !== null;
    valueRef.current = null;
    setValue(null);
    if (wasShown) onHideRef.current?.();
  }, []);

  // Block screen capture / screenshots while the screen is focused.
  useFocusEffect(
    useCallback(() => {
      const releaseCapture = acquireCaptureBlock();
      return () => {
        releaseCapture();
        // On blur: wipe value, clipboard, and timers.
        dropValue();
        clearTimeoutSafe(clipboardTimerRef);
        const wasCopied = takeCopied(copiedRef);
        setCopied(false);
        if (wasCopied) {
          clearClipboardIfMatches(wasCopied).catch(() => {/* ignore */});
        }
      };
    }, [dropValue]),
  );

  // Going to the background drops the shown value. The clipboard keeps a deliberate copy (the
  // person may be pasting it into another app); its own timer still wipes it.
  useEffect(() => {
    if (!hideOnBackground) return undefined;
    const subscription = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state === 'background') dropValue();
    });
    return () => subscription.remove();
  }, [hideOnBackground, dropValue]);

  // Final cleanup on unmount (covers cases where useFocusEffect doesn't fire)
  useEffect(() => {
    return () => {
      clearTimeoutSafe(ttlTimerRef);
      clearTimeoutSafe(clipboardTimerRef);
      releaseSafe(switcherReleaseRef);
      const wasCopied = takeCopied(copiedRef);
      valueRef.current = null;
      if (wasCopied) {
        clearClipboardIfMatches(wasCopied).catch(() => {/* ignore */});
      }
    };
  }, []);

  const hide = useCallback(async () => {
    dropValue();
    clearTimeoutSafe(clipboardTimerRef);
    const wasCopied = takeCopied(copiedRef);
    setCopied(false);
    if (wasCopied) {
      await clearClipboardIfMatches(wasCopied).catch(() => {/* ignore */});
    }
  }, [dropValue]);

  const reveal = useCallback((newValue: string) => {
    clearTimeoutSafe(ttlTimerRef);
    valueRef.current = newValue;
    setValue(newValue);
    setCopied(false);
    if (!switcherReleaseRef.current) switcherReleaseRef.current = acquireAppSwitcherProtection();

    if (ttlSeconds > 0) {
      ttlTimerRef.current = setTimeout(() => {
        // Hide and wipe clipboard if applicable
        hide().catch(() => {/* ignore */});
      }, ttlSeconds * 1000);
    }
  }, [ttlSeconds, hide]);

  const copyToClipboard = useCallback(async (): Promise<boolean> => {
    if (!valueRef.current) return false;
    const snapshot = valueRef.current;
    try {
      await Clipboard.setStringAsync(snapshot);
    } catch {
      return false;
    }
    copiedRef.current = snapshot;
    setCopied(true);

    clearTimeoutSafe(clipboardTimerRef);
    if (clipboardClearMs > 0) {
      clipboardTimerRef.current = setTimeout(() => {
        if (copiedRef.current === snapshot) copiedRef.current = null;
        clearClipboardIfMatches(snapshot).catch(() => {/* ignore */});
        setCopied(false);
        clipboardTimerRef.current = null;
      }, clipboardClearMs);
    }
    return true;
  }, [clipboardClearMs]);

  return { value, reveal, hide, copyToClipboard, copied };
}

/** The value this hook copied, if any, clearing the record of it. */
export function takeCopied(ref: { current: string | null }): string | null {
  const copied = ref.current;
  ref.current = null;
  return copied;
}

function clearTimeoutSafe(ref: { current: ReturnType<typeof setTimeout> | null }): void {
  if (ref.current) {
    clearTimeout(ref.current);
    ref.current = null;
  }
}

function releaseSafe(ref: { current: (() => void) | null }): void {
  const release = ref.current;
  ref.current = null;
  release?.();
}

/**
 * Read the clipboard and only wipe it if the contents still match the
 * value we copied. Avoids stomping on whatever the user has now selected.
 */
async function clearClipboardIfMatches(expected: string): Promise<void> {
  try {
    const current = await Clipboard.getStringAsync();
    if (current === expected) {
      await Clipboard.setStringAsync('');
    }
  } catch {
    // Ignore - best-effort cleanup
  }
}
