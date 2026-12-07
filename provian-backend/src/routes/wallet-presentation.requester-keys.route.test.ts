/**
 * POST /v1/wallet/present/requester-keys — the web app's way to a third-party requester's key (its
 * CSP blocks the requester's own origin). Mounted on the REAL createWalletPresentationRouter.
 * The route returns only what the SSRF-guarded fetch returns; any failure is 502
 * requester_key_unreachable, never an empty success; no wallet is 401.
 */
import { describe, it, expect } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { createWalletPresentationRouter } from './wallet-presentation';
import { fetchRequesterKeysGuarded } from '../core/presentation/requester-keys';

const KEY = { kty: 'OKP', crv: 'Ed25519', x: 'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg', kid: 'k1' };
type Fetch = (domain: string) => Promise<ReadonlyArray<typeof KEY>>;

function appWith(fetchRequesterKeys: Fetch | undefined, userId: string | null = 'user_a') {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (userId) (req as unknown as { user: { id: string } }).user = { id: userId }; next(); });
  app.use('/v1/wallet', createWalletPresentationRouter({
    db: {} as unknown as import('firebase-admin/firestore').Firestore,
    ...(fetchRequesterKeys ? { fetchRequesterKeys } : {}),
  }));
  return app;
}

describe('POST /v1/wallet/present/requester-keys', () => {
  it('returns the keys the guarded fetch returns, for the domain asked', async () => {
    const asked: string[] = [];
    const res = await request(appWith(async (d) => { asked.push(d); return [KEY]; }))
      .post('/v1/wallet/present/requester-keys').send({ domain: 'gate.example.com' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ keys: [KEY] });
    expect(asked).toEqual(['gate.example.com']);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('RED: a failed fetch is 502 requester_key_unreachable, never a success', async () => {
    const res = await request(appWith(async () => { throw new Error('requester domain resolves to a private address'); }))
      .post('/v1/wallet/present/requester-keys').send({ domain: 'evil.example.com' });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'requester_key_unreachable' });
  });

  it('RED: an empty key list is refused too', async () => {
    const res = await request(appWith(async () => [])).post('/v1/wallet/present/requester-keys').send({ domain: 'gate.example.com' });
    expect(res.status).toBe(502);
  });

  it('without the injected seam, the production guarded fetch refuses a non-hostname before any request', async () => {
    for (const domain of ['127.0.0.1', 'localhost', '', 'http://x.com']) {
      await expect(fetchRequesterKeysGuarded(domain)).rejects.toThrow();
      const res = await request(appWith(undefined)).post('/v1/wallet/present/requester-keys').send({ domain });
      expect(res.status).toBe(502);
    }
  });

  it('RED: no wallet session is 401', async () => {
    const res = await request(appWith(async () => [KEY], null)).post('/v1/wallet/present/requester-keys').send({ domain: 'gate.example.com' });
    expect(res.status).toBe(401);
  });
});
