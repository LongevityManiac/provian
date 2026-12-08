/**
 * How the check works each provider's mobile page: where to type, how to send, how to start and end
 * its voice mode, what "still answering" and "signed out" look like. These drive the page like a
 * person's taps do; what counts the chat is always the app's own capture code (session.ts).
 */
import type { SupportedProvider } from '../../src/core/capture/injectedScript';

export interface ProviderActions {
  composer: readonly string[];
  send: readonly string[];
  /** Visible while the provider is still writing its reply. */
  busy: readonly string[];
  /** Beyond the app's own signed-out hints. */
  signedOut: readonly string[];
  /** A path that means the provider sent the page to sign in ('' for none). */
  signInPath: string;
  hasVoice: boolean;
  voiceStart: readonly string[];
  /** Any confirmation a voice mode asks for once started. */
  voiceConfirm: readonly string[];
  voiceEnd: readonly string[];
  /** How long the voice exchange runs before it is ended. */
  voiceListenMs: number;
}

const COMPOSER = ['textarea:not([disabled])', '[contenteditable="true"]', 'div[role="textbox"]'];
const SEND = ['button[aria-label*="Send" i]', 'button[data-testid*="send" i]', 'button[aria-label*="Submit" i]', 'button[type="submit"]'];
const BUSY = ['button[aria-label*="Stop" i]', 'button[data-testid*="stop" i]'];
const VOICE_END = ['button[aria-label*="End" i]', 'button[aria-label*="Stop voice" i]', 'button[aria-label*="Exit" i]', 'button[aria-label*="Close" i]'];

const base = (o: Partial<ProviderActions>): ProviderActions => ({
  composer: COMPOSER, send: SEND, busy: BUSY, signedOut: [], signInPath: '', hasVoice: false,
  voiceStart: [], voiceConfirm: [], voiceEnd: VOICE_END, voiceListenMs: 35_000, ...o,
});

export const PROVIDER_ACTIONS: Record<SupportedProvider, ProviderActions> = {
  // Voice mode's Stop button carries no label or test id, and the generic end selectors would match
  // the off-screen "Close sidebar"; closing the page at the end of the check ends the voice session.
  claude: base({ signInPath: '^/login', hasVoice: true, voiceStart: ['button[aria-label="Use voice mode"]', 'button[aria-label*="voice mode" i]'], voiceEnd: [] }),
  chatgpt: base({ composer: ['#prompt-textarea', ...COMPOSER], send: ['button[data-testid="send-button"]', ...SEND], busy: ['button[data-testid="stop-button"]', ...BUSY], hasVoice: true, voiceStart: ['button[aria-label="Start Voice"]', 'button[data-testid="composer-speech-button"]', 'button[aria-label*="voice mode" i]'], voiceEnd: ['button[aria-label="End Voice"]', ...VOICE_END] }),
  // The mobile page offers Dictate (speech typed into the composer); Gemini Live is in Google's app only.
  gemini: base({ composer: ['rich-textarea [contenteditable="true"]', ...COMPOSER], send: ['button.send-button', 'button[aria-label*="Send message" i]', ...SEND], hasVoice: false }),
  // The mobile page offers Dictation (speech typed into the composer) and no voice mode.
  perplexity: base({ hasVoice: false }),
  grok: base({ hasVoice: true, voiceStart: ['button[aria-label="Voice mode"]', 'button[aria-label*="Voice mode" i]'], voiceEnd: ['button[aria-label="Exit voice mode"]', ...VOICE_END] }),
  // The mobile page offers Dictate (speech typed into the composer) and no voice mode.
  venice: base({ hasVoice: false }),
};
