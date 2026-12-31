import { describe, expect, it, vi } from 'vitest';
import { cmdHalt } from './halt-commands';

const AGENT = 'wallet_aw_12345678';
const NOW = 1_800_000_000_000;

describe('provian halt / lift', () => {
  it('with no signature it sends nothing and says what to sign', async () => {
    const send = vi.fn();
    const out = await cmdHalt('halt', [AGENT], {}, { send, env: {}, now: () => NOW });
    expect(send).not.toHaveBeenCalled();
    expect(out).toMatchObject({ status: 'signature_needed', then_run: `provian halt ${AGENT} --signed-at ${NOW} --signature <0x…>` });
    expect(out?.sign_this_text).toBe(`Halt my agent at every gate\nAgent: ${AGENT}\nTime: 2027-01-15T08:00:00.000Z\nProvian`);
  });

  it('sends a signature made elsewhere with the time it was made', async () => {
    const send = vi.fn(async () => ({ agent_wallet_id: AGENT, halted: false, changed: true }));
    expect(await cmdHalt('lift', [AGENT], { signature: '0xabc', 'signed-at': String(NOW) }, { send, env: {}, now: () => NOW })).toMatchObject({ status: 'ok', halted: false });
    const [action, request] = send.mock.calls[0] as unknown as ['lift', { sign: (t: string) => Promise<string>; signedAtMs: number }];
    expect([action, request.signedAtMs, await request.sign('x')]).toEqual(['lift', NOW, '0xabc']);
  });

  it('a refusal, a missing agent and half a signature are errors', async () => {
    const env = { PROVIAN_OWNER_KEY: `0x${'11'.repeat(32)}` };
    const refuse = async (): Promise<never> => { throw new Error('not_the_owner'); };
    expect(await cmdHalt('halt', [AGENT], {}, { send: refuse, env, now: () => NOW })).toEqual({ status: 'error', error: 'not_the_owner' });
    expect(await cmdHalt('halt', [], {}, { env, now: () => NOW })).toMatchObject({ status: 'error' });
    expect(await cmdHalt('halt', [AGENT], { signature: '0x1' }, { env, now: () => NOW })).toMatchObject({ status: 'error' });
  });
});
