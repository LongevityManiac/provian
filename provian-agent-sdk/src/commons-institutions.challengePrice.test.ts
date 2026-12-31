/** A price named in a signed challenge: burned exactly for Provian's own gates, never raised silently by anyone else. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommonsInstitutions } from './commons-institutions';
import { generateRequesterKey, signDomainChallenge, type ChallengeEnvelope } from './challenge';
import { burnIdForTx } from './presentation';

const KEY = 'a'.repeat(64); const TX = '0x' + 'be'.repeat(32); const PVT = 10n ** 18n;
const signer = generateRequesterKey({ kid: 'k1' }); const now = Math.floor(Date.now() / 1000);
const priced = (domain: string, atomic = 25n * PVT): ChallengeEnvelope => signDomainChallenge({ domain, kid: 'k1', privateKeyPem: signer.privateKeyPem,
  challenge: 'c'.repeat(64), issuedAt: now, expiresAt: now + 900, require: { minimum_burn_atomic: atomic.toString() } });

describe('respondToChallenge with a named price', () => {
  let bank: CommonsInstitutions; let burned: bigint[]; let presented: Array<{ tier: string; challenge_envelope: ChallengeEnvelope }>;
  const respond = (env: ChallengeEnvelope, more: object = {}) => bank.respondToChallenge(env, { privateKeyHex: KEY, rpcUrl: 'https://rpc.test',
    fetchRequesterKeys: async () => [signer.publicJwk], ...more });
  beforeEach(() => {
    burned = []; presented = [];
    bank = new CommonsInstitutions({ relayUrl: 'https://relay.test', walletId: 'wallet_aw_me', apiKey: 'pvn_live_abc', apiSecret: 'pvns_' + 'x'.repeat(64),
      fetch: (async () => new Response('{"ok":true}', { status: 200 })) as typeof fetch });
    vi.spyOn(bank, 'sendBurn').mockImplementation(async (p) => { burned.push(BigInt(p.amountAtomic)); return { txHash: TX, burnId: burnIdForTx('base', TX), amountAtomic: String(p.amountAtomic), chain: 'base' }; });
    vi.spyOn(bank, 'presentationFloorAtomic').mockImplementation(async (tier) => (tier === 'reputation' ? 15n : 5n) * PVT);
    vi.spyOn(bank, 'present').mockImplementation(async (p) => { presented.push(p as never); return { tier: p.tier, presentation: {}, token: 'T' } as never; });
  });

  it('burns exactly the price for provian.ai, on the reputation tier, in one call', async () => {
    const out = await respond(priced('provian.ai'));
    expect(burned).toEqual([25n * PVT]); expect(out).toMatchObject({ tier: 'reputation', burnAmountAtomic: (25n * PVT).toString() });
  });
  it('burns the floor when that is higher than the price', async () => {
    await respond(priced('provian.ai', 10n * PVT)); expect(burned).toEqual([15n * PVT]);
  });
  it('RED: an amount under the price burns nothing, and an earlier burn under it is not presented', async () => {
    await expect(respond(priced('provian.ai'), { burnAmountAtomic: 15n * PVT })).rejects.toThrow('nothing was burned');
    await expect(respond(priced('provian.ai'), { burnTx: { txHash: TX, amountAtomic: 15n * PVT } })).rejects.toThrow('it was not presented');
    expect(burned).toEqual([]); expect(presented).toEqual([]);
  });
  it('RED: another requester cannot raise the burn by itself; accepting its price takes the caller’s own amount', async () => {
    await expect(respond(priced('gate.example.com'))).rejects.toThrow('pass burnAmountAtomic');
    expect(burned).toEqual([]);
    await respond(priced('gate.example.com'), { burnAmountAtomic: 25n * PVT }); expect(burned).toEqual([25n * PVT]);
  });
});
