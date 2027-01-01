import { describe, expect, it } from 'vitest';
import { agentHaltLink, readHaltLinkAgent } from './index';
import { defaultAgentHost } from './web-bot-auth';

const WALLET = 'wallet_aw_6c5e74b0-5202-414a-96d6-818d0a126ac5';

describe('agentHaltLink', () => {
  it('links to an agent by its name, the hostname every agent has, or its wallet id', () => {
    expect(agentHaltLink('atlas.provian.ai')).toBe('https://app.provian.ai/agent-halt#a=atlas.provian.ai');
    expect(agentHaltLink(WALLET)).toBe(`https://app.provian.ai/agent-halt#a=${WALLET}`);
    expect(agentHaltLink(defaultAgentHost(WALLET))).toBe('https://app.provian.ai/agent-halt#a=aw-6c5e74b0-5202-414a-96d6-818d0a126ac5.provian.ai');
    expect(readHaltLinkAgent(defaultAgentHost(WALLET))).toEqual({ kind: 'wallet_host', id: WALLET.slice('wallet_aw_'.length) });
  });

  it('RED: names nothing but one agent', () => {
    for (const bad of [
      '', 'atlas', 'Atlas.provian.ai', ' atlas.provian.ai', 'atlas.provian.ai\n', 'atlas.provian.ai.', 'atlas.provian.ai:443', 'https://atlas.provian.ai', 'atlas.provian.ai/x',
      'atlas.provian.ai&action=halt', 'atlas.provian.ai#x', 'a.b.provian.ai', 'atlas.provian.ai.evil.example', 'evil.example', 'atlas@provian.ai', 'provian.ai', '-atlas.provian.ai', 'at_las.provian.ai',
      'xn--pypal-4ve.provian.ai', 'aw-123.provian.ai', `${'a'.repeat(33)}.provian.ai`, 'wallet_aw_short', `${WALLET}&x=1`, `wallet_aw_${'a'.repeat(129)}`, `0x${'1'.repeat(40)}`,
    ]) {
      expect(() => agentHaltLink(bad), bad).toThrow(TypeError);
    }
    for (const bad of [undefined, null, 7, {}, [WALLET]]) expect(readHaltLinkAgent(bad)).toBeNull();
  });
});
