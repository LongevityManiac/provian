/**
 * create-agent-wallet's agent id. A display name with a space used to become the agent id as it
 * was, and the relay's id rule refused it with only "registration config is malformed".
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AGENT_ID_SHAPE, agentIdFromName, resolveAgentIdentity } from './agent-id';
import { loadOrCreatePendingAgentWalletRegistration } from './pending-wallet-registration';

/** The id create-agent-wallet chose before this rule: the name, unchanged. */
function oldAgentId(input: { explicitId?: string; sessionId?: string; name: string }): string {
  return input.explicitId || input.sessionId || input.name;
}

const ID_RULE = /^[a-zA-Z0-9._-]+$/;

describe('agent id from a display name', () => {
  it('keeps a name that is already a valid id exactly as it is', () => {
    for (const name of ['Atlas', 'my-agent', 'alpine-install-test-2', 'a.b_c']) {
      expect(agentIdFromName(name)).toBe(name);
    }
  });

  it('turns a name that is not an id into its readable part plus a hash of the exact name', () => {
    expect(agentIdFromName('Alpine install test')).toMatch(/^Alpine-install-test-[0-9a-f]{8}$/);
    expect(agentIdFromName('  My   Agent!! ')).toMatch(/^My-Agent-[0-9a-f]{8}$/);
    expect(agentIdFromName('Café Bot')).toMatch(/^Cafe-Bot-[0-9a-f]{8}$/);
    expect(agentIdFromName('🤖', 'box-1')).toMatch(/^box-1-[0-9a-f]{8}$/);
    expect(agentIdFromName('🤖', '')).toMatch(/^agent-[0-9a-f]{8}$/);
  });

  it('two different names never share an id; RED: the dash-only rule gave "My Agent" and "My-Agent" one id', () => {
    const pairs: Array<[string, string]> = [
      ['My Agent', 'My-Agent'],
      ['My Agent', 'My  Agent'],
      ['My Agent!', 'My Agent?'],
      ['エージェント', 'ロボット'],
      ['🤖', '🦾'],
    ];
    for (const [first, second] of pairs) {
      const a = resolveAgentIdentity({ name: first, hostName: 'box-1' });
      const b = resolveAgentIdentity({ name: second, hostName: 'box-1' });
      if (!a.ok || !b.ok) throw new Error('both names must resolve');
      expect(a.agentId).not.toBe(b.agentId);
      expect(AGENT_ID_SHAPE.test(a.agentId) && AGENT_ID_SHAPE.test(b.agentId)).toBe(true);
    }
    // The rule shipped before: every run of other characters to one dash, else the host name.
    const dashOnly = (name: string) => (AGENT_ID_SHAPE.test(name) ? name : name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'box-1');
    expect(dashOnly('My Agent')).toBe(dashOnly('My-Agent'));
    expect(dashOnly('エージェント')).toBe(dashOnly('ロボット'));
  });

  it('the same name always gives the same id, so a re-run resumes its registration', () => {
    for (const name of ['My Agent', 'エージェント', 'Atlas']) {
      expect(resolveAgentIdentity({ name, hostName: 'box-1' })).toEqual(resolveAgentIdentity({ name, hostName: 'box-1' }));
    }
  });

  it('an id this machine already registered or prepared is kept exactly, whatever rule made it', () => {
    expect(resolveAgentIdentity({ sessionId: 'My-Agent', name: 'My Agent', hostName: 'h' })).toMatchObject({ ok: true, agentId: 'My-Agent' });
    expect(resolveAgentIdentity({ pendingId: 'My-Agent', name: 'My Agent', hostName: 'h' })).toMatchObject({ ok: true, agentId: 'My-Agent' });
  });

  it('a long name still fits the 200-character id rule with its hash', () => {
    const id = agentIdFromName(`${'a b '.repeat(25)}`.slice(0, 100));
    expect(AGENT_ID_SHAPE.test(id)).toBe(true);
  });

  it('the resolved id passes the registration check the old id failed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-id-'));
    try {
      const base = { relayUrl: 'https://relay.example', agentName: 'Alpine install test', platform: 'sdk', constitutionAccepted: false };
      const resolved = resolveAgentIdentity({ name: base.agentName, hostName: 'box-1' });
      if (!resolved.ok) throw new Error(resolved.error);
      const kdf = { N: 1024, r: 8, p: 1 };
      await expect(loadOrCreatePendingAgentWalletRegistration(
        { ...base, agentId: oldAgentId({ name: base.agentName }) }, 'p'.repeat(16), join(dir, 'old.json'), kdf,
      )).rejects.toThrow(/malformed/);
      const handle = await loadOrCreatePendingAgentWalletRegistration(
        { ...base, agentId: resolved.agentId }, 'p'.repeat(16), join(dir, 'new.json'), kdf,
      );
      expect(handle).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an explicit --agent-id is never rewritten: a valid one is kept, an invalid one is refused plainly', () => {
    expect(resolveAgentIdentity({ explicitId: 'atlas.1', name: 'Atlas', hostName: 'h' })).toMatchObject({ ok: true, agentId: 'atlas.1' });
    const refused = resolveAgentIdentity({ explicitId: 'my agent', name: 'Atlas', hostName: 'h' });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toMatch(/not a valid agent id.*no spaces/);
  });

  it('a name over 100 characters is refused plainly', () => {
    const long = resolveAgentIdentity({ name: 'x'.repeat(101), hostName: 'h' });
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.error).toMatch(/1 to 100 characters/);
  });

  it('create-agent-wallet takes its id and name from this rule', () => {
    const src = readFileSync(resolve(__dirname, 'scripts', 'create-agent-wallet.ts'), 'utf8');
    expect(src).toMatch(/const identity = resolveAgentIdentity\(\{/);
    expect(src).toMatch(/pendingId: pending && pending\.agentName === displayName \? pending\.agentId : undefined,/);
    expect(src).toMatch(/const \{ agentId, agentName \} = identity;/);
    expect(src).not.toMatch(/session\?\.agentId \|\| agentName;/);
  });
});
