import { challengeMinimumBurnAtomic, parseChallengeEnvelope, verifyChallengeEnvelope, type ChallengeEnvelope } from './challenge';

// ── A named minimum burn (one vector, pinned identically in the relay, SDK, MCP and app) ─────────
describe('pinned vector: require=minimum_burn_atomic', () => {
  const priced = {
    v: 1, audience: 'gate.example.com', challenge: 'a'.repeat(64), require: { minimum_burn_atomic: '25000000000000000000' },
    issuedAt: 1790000000, expiresAt: 1790000900, presenter: '0x5e645329ea23a84d6fb6006376f0b2b5e3b575f5',
    requester: { type: 'domain', id: 'gate.example.com', kid: 'k1' }, sig: 'DL5vPAYgFgdpuq2w9rcXG8cfwh3ztGbvmnAgmU-Kafz1I-92fSj_1RwgeJzCGktOVumoBfWUSDdsU_-bE5njBA',
  };
  const check = (env: unknown) => verifyChallengeEnvelope(parseChallengeEnvelope(env) as ChallengeEnvelope, {
    fetchRequesterKeys: async () => [{ kty: 'OKP', crv: 'Ed25519', x: 'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg', kid: 'k1' }], nowSeconds: 1790000100,
  });

  it('verifies the pinned bytes and reads the price', async () => {
    expect((await check(JSON.stringify(priced))).status).toBe('verified');
    expect(challengeMinimumBurnAtomic(parseChallengeEnvelope(priced))).toBe(BigInt('25000000000000000000'));
  });

  it('RED: a changed price breaks the signature; an unsigned, oversized or malformed one is no challenge at all', async () => {
    expect(await check({ ...priced, require: { minimum_burn_atomic: '15000000000000000000' } })).toMatchObject({ status: 'invalid', reason: 'bad_signature' });
    expect(parseChallengeEnvelope({ audience: 'gate.example.com', challenge: 'a'.repeat(64), require: priced.require })).toBeNull();
    for (const minimum_burn_atomic of ['0', '-1', '1.5', '01', '500000000000000000001', '', 25, true, null]) {
      expect(parseChallengeEnvelope({ ...priced, require: { minimum_burn_atomic } })).toBeNull();
    }
  });
});
