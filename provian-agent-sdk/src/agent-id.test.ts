/**
 * create-agent-wallet's agent id. A display name with a space used to become the agent id as it
 * was, and the relay's id rule refused it with only "registration config is malformed".
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { agentIdFromName, resolveAgentIdentity } from './agent-id';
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

  it('turns spaces and other characters into single dashes', () => {
    expect(agentIdFromName('Alpine install test')).toBe('Alpine-install-test');
    expect(agentIdFromName('  My   Agent!! ')).toBe('My-Agent');
    expect(agentIdFromName('Café Bot')).toBe('Cafe-Bot');
    expect(agentIdFromName('🤖')).toBeNull();
  });

  it('a name with a space resolves to an id the relay rule accepts; RED: the old choice did not', () => {
    const input = { name: 'Alpine install test', hostName: 'box-1' };
    const resolved = resolveAgentIdentity(input);
    expect(resolved).toEqual({ ok: true, agentId: 'Alpine-install-test', agentName: 'Alpine install test' });
    expect(ID_RULE.test(oldAgentId(input))).toBe(false);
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

  it('falls back to the host name when nothing of the name is usable, and refuses when neither is', () => {
    expect(resolveAgentIdentity({ name: '🤖', hostName: 'box-1' })).toMatchObject({ ok: true, agentId: 'box-1', agentName: '🤖' });
    const none = resolveAgentIdentity({ name: '🤖', hostName: '' });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toMatch(/--agent-id/);
  });

  it('a name over 100 characters is refused plainly', () => {
    const long = resolveAgentIdentity({ name: 'x'.repeat(101), hostName: 'h' });
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.error).toMatch(/1 to 100 characters/);
  });

  it('create-agent-wallet takes its id and name from this rule', () => {
    const src = readFileSync(resolve(__dirname, 'scripts', 'create-agent-wallet.ts'), 'utf8');
    expect(src).toMatch(/const identity = resolveAgentIdentity\(\{/);
    expect(src).toMatch(/const \{ agentId, agentName \} = identity;/);
    expect(src).not.toMatch(/session\?\.agentId \|\| agentName;/);
  });
});
