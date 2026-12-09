/**
 * Retry held drafts when opening the app or when a refresh signal can make them
 * deliverable. Never prompts for credentials.
 */
import React from 'react';
import useCommonsStore from '../../store/commonsStore';
import { flushPendingThreadDrafts } from './pendingThreadDrafts';
import { subscribeAppRefresh } from '../refresh/refreshTriggers';

export function usePendingThreadDraftFlush(): void {
    const myId = useCommonsStore((s) => s.profile?.wallet_id ?? null);
    React.useEffect(() => {
        if (!myId) return;
        const flush = () => { void flushPendingThreadDrafts(myId); };
        flush();
        return subscribeAppRefresh(flush);
    }, [myId]);
}
