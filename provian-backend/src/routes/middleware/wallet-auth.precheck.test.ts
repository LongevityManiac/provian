/**
 * The large-body gate checks a wallet token before the body is read. The precheck must
 * verify everything that needs no body (signature, expiry, method/path binding) and must
 * NOT consume the single-use jti, or the full verification after the body would refuse the
 * same token as a replay.
 */
import crypto from 'crypto';
import type { Request } from 'express';
import { precheckWalletAuthToken, verifyWalletAuthToken, type WalletAuthDeps } from './wallet-auth';

const SECRET = 'secret_precheck';
const PATH = '/v1/archive/mobile/parts';
const BODY = JSON.stringify({ part: 'x'.repeat(64) });

function token(over: Record<string, unknown> = {}, secret = SECRET): string {
  const now = Date.now();
  const payloadB64 = Buffer.from(JSON.stringify({
    sub: 'user_precheck', device_id: 'device_precheck', iat: now, exp: now + 90_000, jti: crypto.randomUUID(),
    mth: 'POST', pth: PATH, bh: crypto.createHash('sha256').update(BODY).digest('hex'), ...over,
  })).toString('base64');
  return `${payloadB64}.${crypto.createHmac('sha256', secret).update(payloadB64).digest('hex')}`;
}

function deps(): WalletAuthDeps & { consumed: Set<string> } {
  const consumed = new Set<string>();
  return {
    consumed,
    cache: {
      isEnabled: () => true,
      setNx: async (k: string) => (consumed.has(k) ? false : (consumed.add(k), true)),
    } as never,
    db: { collection: (name: string) => ({ doc: () => ({ async get() { return name === 'auth_secrets' ? { exists: true, data: () => ({ secret: SECRET }) } : { exists: false }; } }) }) } as never,
  };
}

describe('precheckWalletAuthToken', () => {
  it('accepts a valid token without consuming its jti; the full verification afterwards still succeeds once', async () => {
    const d = deps();
    const t = token();
    expect(await precheckWalletAuthToken(t, { method: 'POST', path: PATH }, d)).toEqual({ ok: true, userId: 'user_precheck', deviceId: 'device_precheck' });
    expect(d.consumed.size).toBe(0);
    const req = { method: 'POST', originalUrl: PATH, rawBody: BODY, body: {}, query: {}, headers: {}, socket: {} } as unknown as Request;
    const full = await verifyWalletAuthToken(t, req, d);
    expect(full.ok).toBe(true);
    expect(d.consumed.size).toBe(1);
    expect((await verifyWalletAuthToken(t, req, d)).ok).toBe(false); // replay still refused
  });

  it('refuses a forged signature, an expired token, and a token bound to another method or path', async () => {
    const d = deps();
    expect(await precheckWalletAuthToken(token({}, 'wrong'), { method: 'POST', path: PATH }, d)).toMatchObject({ ok: false, status: 401, error: 'Invalid token signature' });
    expect(await precheckWalletAuthToken(token({ exp: Date.now() - 1 }), { method: 'POST', path: PATH }, d)).toMatchObject({ ok: false, error: 'Token expired' });
    expect(await precheckWalletAuthToken(token({ mth: 'GET' }), { method: 'POST', path: PATH }, d)).toMatchObject({ ok: false, error: 'Token method mismatch' });
    expect(await precheckWalletAuthToken(token({ pth: '/v1/devices' }), { method: 'POST', path: PATH }, d)).toMatchObject({ ok: false, error: 'Token path mismatch' });
    expect(await precheckWalletAuthToken('not-a-token', { method: 'POST', path: PATH }, d)).toMatchObject({ ok: false });
    expect(d.consumed.size).toBe(0);
  });

  it('the full verification still refuses a body that does not match the token', async () => {
    const d = deps();
    const req = { method: 'POST', originalUrl: PATH, rawBody: BODY + ' ', body: {}, query: {}, headers: {}, socket: {} } as unknown as Request;
    expect(await verifyWalletAuthToken(token(), req, d)).toMatchObject({ ok: false, error: 'Token body hash mismatch' });
  });
});
