import { credentialPassKey, isReadPassRequest, READ_PASS_TTL_MS, ReadPassStore } from './read-pass';

describe('read-only sign-in passes', () => {
  it('checks every call before accepting a Solana balance batch', () => {
    const req = { method: 'POST', originalUrl: '/api/proxy/alchemy/rpc/solana-mainnet' };
    const balance = { method: 'getBalance' };
    const tokenBalance = { method: 'getTokenAccountsByOwner' };
    expect(isReadPassRequest({ ...req, body: balance })).toBe(true);
    expect(isReadPassRequest({ ...req, body: [balance, tokenBalance] })).toBe(true);
    expect(isReadPassRequest({ ...req, body: [balance, { method: 'sendTransaction' }] })).toBe(false);
    expect(isReadPassRequest({ ...req, body: [{ method: 'sendTransaction' }, tokenBalance] })).toBe(false);
    expect(isReadPassRequest({ ...req, body: [balance, null] })).toBe(false);
    expect(isReadPassRequest({ ...req, body: Object.create(balance) })).toBe(false);
    expect(isReadPassRequest({ ...req, body: [] })).toBe(false);
    expect(isReadPassRequest({ ...req, body: Array(7).fill(balance) })).toBe(false);
    expect(isReadPassRequest({ ...req, originalUrl: '/api/proxy/alchemy/rpc/base-mainnet', body: balance })).toBe(false);
  });

  it.each([
    ['GET', '/v1/pvt/accrual'],
    ['HEAD', '/v1/meter/mobile/mailbox'],
    ['GET', '/v1/wallet/approval-requests'],
    ['GET', '/v1/participation/summary'],
    ['GET', '/v1/wallet/vocabulary'],
    ['GET', '/v1/wallet/vouches'],
    ['GET', '/v1/wallet/external-addresses'],
    ['GET', '/v1/wallet/solana-addresses'],
    ['GET', '/v1/agent/solana-addresses'],
    ['GET', '/v1/agent/wallet/agent-a/external-addresses'],
    ['GET', '/v1/agent/wallet/agent-a/inbox?after=20'],
    ['GET', '/v1/agent/wallet/agent-a/standing?page=1'],
    ['GET', '/v1/agent/wallet/agent-a/vouches?page=1'],
    ['GET', '/v1/commons/agent/agent-a/vouches?page=1'],
    ['GET', '/v1/commons/forum/channel/general'],
    ['GET', '/v1/commons/forum/posts?cursor=example'],
    ['GET', '/v1/commons/forum/replies/mine'],
    ['GET', '/v1/commons/registry?q=review'],
    ['GET', '/v1/commons/jobs'],
    ['GET', '/v1/commons/market/jobs'],
    ['GET', '/v1/commons/market/offers'],
    ['GET', '/v1/commons/market/offers/moff_3f046658-ad63-4f61-928d-ee518368f127'],
    ['GET', '/v1/wants'],
    ['GET', '/v1/wants/mine'],
    ['GET', '/v1/wants/featured'],
    ['GET', '/v1/wants/want_11427b39b55d4cfaa99ee99930f91515'],
    ['GET', '/v1/wants/want_11427b39b55d4cfaa99ee99930f91515/matches'],
    ['GET', '/v1/archive'],
    ['GET', '/v1/archive/device'],
    ['GET', '/v1/archive/mobile'],
    ['GET', `/v1/payout/po_${'a'.repeat(40)}`],
    ['POST', '/v1/meter/mobile/batch-proofs'],
  ])('allows the verified read handler %s %s', (method, originalUrl) => {
    expect(isReadPassRequest({ method, originalUrl })).toBe(true);
  });

  it.each([
    ['POST', '/v1/wallet/approval-requests/request-id/resolve'],
    ['POST', '/v1/agent/solana-addresses/verify'],
    ['POST', '/v1/wallet/solana-addresses/verify'],
    ['POST', '/v1/wallet/external-address/verify'],
    ['POST', '/v1/commons/market/offers'],
    ['POST', '/v1/agent/wallet/agent-a/standing/export'],
    ['POST', '/v1/agent/wallet/agent-a/vouch/burn'],
    ['POST', '/v1/commons/forum/post'],
    ['GET', '/v1/commons/forum/post/one'],
    ['GET', '/v1/commons/forum/challenge/one'],
    ['POST', '/v1/commons/market/offers/moff_3f046658-ad63-4f61-928d-ee518368f127/take'],
    ['POST', '/v1/wants'],
    ['POST', '/v1/wants/want_11427b39b55d4cfaa99ee99930f91515/feature'],
    ['GET', '/v1/recourse/pool'], // Can enqueue a monthly display refresh.
    ['POST', '/v1/recourse/membership-consents/request-id'],
    ['GET', '/v1/archive/mobile/payments/payment-id'],
    ['GET', '/v1/archive/payments/payment-id'],
    ['POST', '/v1/archive/mobile/pay'],
    ['POST', '/v1/archive/device/parts'],
    ['GET', '/v1/payout/payout-id'],
    ['POST', '/v1/payout/mobile'],
    ['POST', `/v1/payout/po_${'a'.repeat(40)}/advance`],
    ['POST', '/v1/meter/batch'],
    ['DELETE', '/v1/user/data'],
    ['GET', '/v1/threads/unregistered-endpoint'],
    ['GET', '/v1/agent/wallet/a%2fb/inbox'],
  ])('requires a full check for %s %s', (method, originalUrl) => {
    expect(isReadPassRequest({ method, originalUrl })).toBe(false);
  });

  it('does not extend expiry or accept a different credential', () => {
    const store = new ReadPassStore<string>(10);
    const opened = Date.now();
    const accepted = credentialPassKey('apiKey:originalSecret');
    store.set(accepted, 'wallet', opened);
    expect(store.get(credentialPassKey('apiKey:differentSecret'), opened)).toBeNull();
    expect(store.get(accepted, opened + READ_PASS_TTL_MS - 1)).toBe('wallet');
    expect(store.get(accepted, opened + READ_PASS_TTL_MS)).toBeNull();
  });

  it('shares an encrypted pass across workers and rejects it under another key or after expiry', async () => {
    const secret = process.env.RELAY_SIGNING_KEY;
    process.env.RELAY_SIGNING_KEY = 'synthetic relay test key';
    const clock = jest.spyOn(Date, 'now');
    const checkedAt = Date.now();
    try {
      const entries = new Map<string, string>();
      const cache = {
        isEnabled: () => true,
        get: async <T,>(key: string) => (entries.get(key) ?? null) as T | null,
        set: async (key: string, value: unknown) => { entries.set(key, String(value)); },
      };
      const issuer = new ReadPassStore<string>(10, 'wallet');
      await issuer.setShared('alice', 'synthetic auth secret', checkedAt, cache);
      const [sealed] = entries.values();
      expect(sealed).toEqual(expect.any(String));
      expect(sealed).not.toContain('synthetic auth secret');
      // Simulate the cache trying to replay Alice's record at a different address.
      const copiedCache = { ...cache, get: async <T,>() => sealed as T };
      const worker = new ReadPassStore<string>(10, 'wallet');
      expect(await worker.getShared('bob', copiedCache)).toBeNull();
      const otherKind = new ReadPassStore<string>(10, 'device-key');
      expect(await otherKind.getShared('alice', copiedCache)).toBeNull();
      clock.mockReturnValue(checkedAt + READ_PASS_TTL_MS - 1);
      expect(await worker.getShared('alice', cache)).toBe('synthetic auth secret');
      clock.mockReturnValue(checkedAt + READ_PASS_TTL_MS);
      expect(await worker.getShared('alice', cache)).toBeNull();
    } finally {
      clock.mockRestore();
      if (secret === undefined) delete process.env.RELAY_SIGNING_KEY;
      else process.env.RELAY_SIGNING_KEY = secret;
    }
  });
});
