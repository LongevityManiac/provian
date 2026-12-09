import { credentialPassKey, isReadPassRequest, READ_PASS_TTL_MS, ReadPassStore } from './read-pass';

describe('read-only sign-in passes', () => {
  it.each([
    ['GET', '/v1/pvt/accrual'],
    ['HEAD', '/v1/meter/mobile/mailbox'],
    ['GET', '/v1/wallet/approval-requests'],
    ['GET', '/v1/agent/wallet/agent-a/inbox?after=20'],
    ['POST', '/v1/meter/mobile/batch-proofs'],
  ])('allows the verified read handler %s %s', (method, originalUrl) => {
    expect(isReadPassRequest({ method, originalUrl })).toBe(true);
  });

  it.each([
    ['POST', '/v1/wallet/approval-requests/request-id/resolve'],
    ['GET', '/v1/archive/mobile/payments/payment-id'],
    ['GET', '/v1/payout/payout-id'],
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
});
