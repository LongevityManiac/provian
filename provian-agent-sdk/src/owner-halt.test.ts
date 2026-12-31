import fs from 'fs';
import path from 'path';
import { recoverMessageAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { haltAgent, liftAgentHalt, ownerHaltSigningText, ownerKeySigner } from './owner-halt';

const KEY = `0x${'11'.repeat(32)}`;
const AGENT = 'wallet_aw_12345678';

describe('owner halt', () => {
  it('sends the owner-signed request the relay reads', async () => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push({ url: String(url), body });
      return new Response(JSON.stringify({ agent_wallet_id: AGENT, halted: body.action === 'halt', changed: true }));
    }) as typeof fetch;
    const request = { agentWalletId: AGENT, sign: ownerKeySigner(KEY), signedAtMs: 1_800_000_000_000, fetchFn };
    expect(await haltAgent(request)).toEqual({ agent_wallet_id: AGENT, halted: true, changed: true });
    expect(await liftAgentHalt(request)).toMatchObject({ halted: false });
    for (const [i, action] of (['halt', 'lift'] as const).entries()) {
      expect(sent[i].url).toBe('https://api.provian.ai/v1/agent-halts');
      const text = ownerHaltSigningText({ action, agentWalletId: AGENT, signedAtMs: 1_800_000_000_000 });
      expect(await recoverMessageAddress({ message: text, signature: sent[i].body.signature as Hex })).toBe(privateKeyToAccount(KEY as Hex).address);
      expect(JSON.stringify(sent[i])).not.toContain('11'.repeat(32));
    }
  });

  it('names the refusal, and never reads a reply without a state as done', async () => {
    const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
    const base = { agentWalletId: AGENT, sign: async () => '0x' };
    await expect(haltAgent({ ...base, fetchFn: reply(403, { error: 'not_the_owner' }) })).rejects.toMatchObject({ status: 403, reason: 'not_the_owner' });
    await expect(haltAgent({ ...base, fetchFn: reply(200, {}) })).rejects.toThrow('http_200');
    expect(() => ownerKeySigner('0x12')).toThrow('owner_key_malformed');
  });

  it('signs the same text the relay checks', () => {
    const body = (file: string): string => /export function ownerHaltSigningText[\s\S]*?\n}\n/.exec(fs.readFileSync(path.join(__dirname, file), 'utf8'))?.[0] ?? '';
    const sdk = body('owner-halt.ts');
    expect(sdk).toContain('Halt my agent at every gate');
    expect(body('../../provian-backend/src/core/agent-wallet/owner-halt.ts')).toBe(sdk);
  });
});
