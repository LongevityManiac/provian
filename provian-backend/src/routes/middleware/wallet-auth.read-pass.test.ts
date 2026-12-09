import { createHash, createHmac, randomUUID } from 'crypto';
import type { Request } from 'express';
import { observeActorSession } from '../../core/jurisdiction/mint-compliance';
import { walletReadPasses } from '../../core/auth/read-pass';
import { verifyWalletAuthToken, type WalletAuthDeps } from './wallet-auth';

jest.mock('../../core/jurisdiction/mint-compliance', () => ({ observeActorSession: jest.fn() }));

const actor = 'wallet_read_pass_fixture';
const device = 'device_read_pass_fixture';
const route = '/v1/pvt/accrual';
const original = 'first-wallet-secret';

function signedRequest(method: string, path: string, secret: string, body?: unknown) {
  const rawBody = body === undefined ? '' : JSON.stringify(body);
  const bh = createHash('sha256').update(rawBody).digest('hex');
  const payload = Buffer.from(JSON.stringify({
    sub: actor, device_id: device, exp: Date.now() + 60_000, jti: randomUUID(), mth: method, pth: path, bh,
  })).toString('base64');
  const signature = createHmac('sha256', secret).update(payload).digest('hex');
  return { token: `${payload}.${signature}`, req: { method, originalUrl: path, rawBody, body } as Request };
}

it('rechecks the token and nonce without Firestore for a live read pass, and reloads credentials for a write', async () => {
  walletReadPasses.clear();
  const observed = jest.mocked(observeActorSession);
  observed.mockClear();
  let current = original;
  const get = jest.fn(async (collection: string) => collection === 'auth_secrets'
    ? { exists: true, data: () => ({ secret: current }) }
    : { exists: false, data: () => undefined });
  const used = new Set<string>();
  const deps = {
    db: { collection: (name: string) => ({ doc: () => ({ get: () => get(name) }) }) },
    cache: { isEnabled: () => true, setNx: async (key: string) => {
      if (used.has(key)) return false;
      used.add(key);
      return true;
    } },
  } as unknown as WalletAuthDeps;
  const verify = ({ token, req }: ReturnType<typeof signedRequest>) => verifyWalletAuthToken(token, req, deps);

  expect(await verify(signedRequest('GET', route, original))).toMatchObject({ ok: true, userId: actor });
  expect(get).toHaveBeenCalled();
  expect(observed).toHaveBeenCalledTimes(1);
  get.mockClear();
  current = 'rotated-wallet-secret';
  const read = signedRequest('GET', route, original);
  expect(await verify(read)).toMatchObject({ ok: true, userId: actor });
  expect(await verify(read)).toMatchObject({ ok: false, status: 401 });
  const solana = '/api/proxy/alchemy/rpc/solana-mainnet';
  const balance = { method: 'getBalance' };
  expect(await verify(signedRequest('POST', solana, original, [balance]))).toMatchObject({ ok: true, userId: actor });
  expect(get).not.toHaveBeenCalled();
  expect(observed).toHaveBeenCalledTimes(1);
  expect(await verify(signedRequest('POST', solana, original, [balance, { method: 'sendTransaction' }])))
    .toMatchObject({ ok: false, status: 401 });
  expect(get).toHaveBeenCalled();
  get.mockClear();
  expect(await verify(signedRequest('POST', '/v1/payout', original))).toMatchObject({ ok: false, status: 401 });
  expect(get).toHaveBeenCalled();
  walletReadPasses.clear();
});
