/** The halt control: on the agent's page, shown only for a state the relay stated, and signed by the owner. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (p: string) => readFileSync(resolve(__dirname, '../../..', p), 'utf8');

describe('OwnerHaltCard wiring', () => {
  it('shows only when the relay said whether the agent is stopped, never a guess', () => {
    expect(read('src/screens/Agent/AgentDetailScreen.tsx')).toMatch(/typeof agent\.linked\?\.owner_halted === 'boolean' && \(\s*<OwnerHaltCard/);
    expect(read('provian-backend/src/server.ts')).toMatch(/isHalted\(db, doc\.id\)\.catch\(\(\) => null\)/);
  });

  it('opens the agent a halt link resolved to by its wallet, since an agent chooses its own id', () => {
    const screen = read('src/screens/Agent/AgentDetailScreen.tsx');
    expect(screen).toContain('resolveAgentDetailSource(agentWalletId ?? agentId, linked_agents.map((a) => (agentWalletId === undefined ? a.agent_id : a.wallet_id)))');
    // The page takes nothing else from a link: no action, and nothing chosen in advance.
    expect(read('src/navigation/types.ts')).toContain('AgentDetail: { agentId: string; agentWalletId?: string };');
  });

  it('sends the signed request alone: no account credential authorizes a halt', () => {
    const relay = read('src/services/RelayAPIService.ts');
    const send = relay.slice(relay.indexOf('async sendOwnerHalt'), relay.indexOf('async endAgentLink'));
    expect(send).toMatch(/\/v1\/agent-halts/);
    expect(send).not.toMatch(/makeAuthenticatedRequest|Authorization/);
  });

  it('says what a halt does not stop', () => {
    const en = JSON.parse(read('src/i18n/locales/en.json')) as { agentDetail: Record<string, string> };
    expect(en.agentDetail.haltConfirmBody).toMatch(/keeps recording, earning and spending/);
  });
});
