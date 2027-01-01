/**
 * Whose agent does a halt link name? The relay's list of this person's linked agents decides, never a
 * cached copy: a list that can't be read means nobody knows yet, which is not the same as "not yours".
 */
import RelayAPIService from '../../services/RelayAPIService';
import { apiFetch } from '../network/apiFetch';
import { resolveRelayBaseUrl } from '../relay/DevHostDiscovery';
import { readHaltLinkAgent } from './agent-halt-link';

export type HaltTarget =
    | { readonly status: 'owner'; readonly agentId: string; readonly walletId: string }
    | { readonly status: 'not_owner' | 'no_agent' | 'unknown' };

/** The wallet id of the agent that claimed a name, or null when none has. Throws when the relay gave no answer. */
async function agentWalletForName(name: string): Promise<string | null> {
    // A URL of its own each time: iOS turns a cached answer into an empty 304.
    const response = await apiFetch(`${resolveRelayBaseUrl()}/v1/names/${encodeURIComponent(name)}?_=${Date.now()}`, { method: 'GET', cache: 'no-store' });
    const body = await response.json() as { error?: unknown; name_normalized?: unknown; wallet_id?: unknown };
    if (response.status === 404 && body.error === 'name not claimed') return null;
    if (!response.ok || body.name_normalized !== name || typeof body.wallet_id !== 'string') throw new Error(`HTTP ${response.status}`);
    return body.wallet_id;
}

export async function resolveHaltTarget(agent: string): Promise<HaltTarget> {
    const asked = readHaltLinkAgent(agent);
    if (asked === null) return { status: 'no_agent' };
    try {
        const walletId = asked.kind === 'name' ? await agentWalletForName(asked.name) : asked.kind === 'wallet' ? asked.walletId : null;
        if (asked.kind === 'name' && walletId === null) return { status: 'no_agent' };
        const { linked_agents } = await RelayAPIService.getLinkedAgents({ throwOnError: true });
        const own = linked_agents.find((a) => (asked.kind === 'wallet_host' ? a.wallet_id.toLowerCase() === `wallet_aw_${asked.id}` : a.wallet_id === walletId));
        if (own === undefined) return { status: 'not_owner' };
        // Without the stored state the agent's page shows no halt control, so there is nothing to open yet.
        if (typeof own.owner_halted !== 'boolean') return { status: 'unknown' };
        return { status: 'owner', agentId: own.agent_id, walletId: own.wallet_id };
    } catch {
        return { status: 'unknown' };
    }
}
