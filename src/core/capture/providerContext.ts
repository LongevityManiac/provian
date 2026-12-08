/**
 * The provider conversation a chat-screen URL is on, as the session state machine reads it: which
 * provider, which thread (null for a fresh chat that has no thread yet), and how its sessions are
 * bounded. A provider's sign-in page is not its chat surface, so it is no conversation.
 *
 * Shared by the chat screen and the daily chat-witness check, so both judge a URL the same way.
 */
import { PROVIDER_CATALOG } from './catalog';
import { matchUrlToProvider, extractSessionId, type ProviderEntry, type SessionBoundaryMode } from './ProviderCatalog';
import type { ProviderContext } from './MobileSessionStateMachine';
import { threadKeyFromUrl } from './turnMarkers';
import { isAuthUrl } from './chatScreenSignals';

export function providerContextFromUrl(url: string): ProviderContext | null {
    // A provider's sign-in page is not its chat surface: signing in is not a chat.
    if (isAuthUrl(url)) return null;
    const entry: ProviderEntry | null = matchUrlToProvider(url, PROVIDER_CATALOG);
    if (!entry) return null;
    const boundaryMode: SessionBoundaryMode = entry.session_boundary;
    // Every conversation URL carries a key; null means a fresh chat that has no thread yet.
    const catalogId = entry.session_id_extraction ? extractSessionId(url, entry) : null;
    const sessionId = boundaryMode === 'url_session_id'
        ? catalogId ?? threadKeyFromUrl(entry.provider, url)
        : catalogId;
    const timestampGapMs = entry.timestamp_gap_seconds === null
        ? null
        : entry.timestamp_gap_seconds * 1000;
    return {
        provider: entry.provider,
        sessionId,
        boundaryMode,
        timestampGapMs,
    };
}
