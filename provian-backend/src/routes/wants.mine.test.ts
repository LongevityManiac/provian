/**
 * GET /v1/wants/mine answers the AUTHENTICATED caller's own wants. The wallet comes from the
 * credential the route checked, never from anything the caller sends, and "mine" is never read as
 * a want id.
 */
import express from 'express';
import request from 'supertest';

const mockAuth: { current: { walletId: string; agentId: string; actorAddress: string | null; isAgent: boolean } | null } = { current: null };
jest.mock('./middleware/commons-auth', () => ({
  __esModule: true,
  requireAuth: jest.fn(async (_req: unknown, res: { status: (code: number) => { json: (body: unknown) => void } }) => {
    if (!mockAuth.current) { res.status(401).json({ error: 'Authentication required' }); return null; }
    return mockAuth.current;
  }),
}));

const mockListMyWants = jest.fn(async (..._args: unknown[]) => ({ items: [{ want_id: 'want_mine' }], nextCursor: 'next' }));
const mockGetWant = jest.fn(async (..._args: unknown[]) => ({ want_id: 'want_by_id' }));
jest.mock('../core/commons/featured', () => ({
  ...jest.requireActual('../core/commons/featured'),
  listFeaturedPage: async () => ({ featured: [{ rank: 1, item_id: 'want_boosted' }], next_cursor: null }),
}));
jest.mock('../core/commons/wants', () => ({
  __esModule: true,
  ...jest.requireActual('../core/commons/wants'),
  fulfillWant: jest.fn(),
  listMyWants: (...args: unknown[]) => mockListMyWants(...args),
  getWant: (...args: unknown[]) => mockGetWant(...args),
  featuredWantViews: async (_deps: unknown, slots: { item_id: string }[]) => slots.map((s) => ({ want_id: s.item_id, status: 'open' })),
}));

import { fulfillWant } from '../core/commons/wants';
import { createWantsRouter } from './wants';

function app(allowed = true) {
  const a = express();
  a.use(express.json());
  const deps = { db: {}, cache: { checkRateLimit: async () => ({ allowed, retryAfter: 7 }) } };
  a.use('/v1/wants', createWantsRouter(deps as never));
  return a;
}

beforeEach(() => {
  mockAuth.current = null;
  mockListMyWants.mockClear();
  mockGetWant.mockClear();
});

describe('GET /v1/wants/mine', () => {
  it('RED: refuses a caller with no credential, and reads nothing', async () => {
    const res = await request(app()).get('/v1/wants/mine');
    expect(res.status).toBe(401);
    expect(mockListMyWants).not.toHaveBeenCalled();
    expect(mockGetWant).not.toHaveBeenCalled();
  });

  it('answers the authenticated wallet\'s wants with the list shape the public browse uses', async () => {
    mockAuth.current = { walletId: 'user_alice', agentId: 'user_alice', actorAddress: null, isAgent: false };
    const res = await request(app()).get('/v1/wants/mine?status=open&limit=25&cursor=abc');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ wants: [{ want_id: 'want_mine' }], count: 1, next_cursor: 'next' });
    expect(mockListMyWants).toHaveBeenCalledTimes(1);
    expect(mockListMyWants.mock.calls[0].slice(1)).toEqual(['user_alice', { status: 'open', limit: 25, cursor: 'abc' }]);
    // "mine" is not a want id
    expect(mockGetWant).not.toHaveBeenCalled();
  });

  it('RED: the wallet is the credential\'s, whatever the caller names in the query', async () => {
    mockAuth.current = { walletId: 'user_alice', agentId: 'user_alice', actorAddress: null, isAgent: false };
    await request(app()).get('/v1/wants/mine?poster_wallet_id=user_bob&wallet_id=user_bob&walletId=user_bob');
    expect(mockListMyWants.mock.calls[0][1]).toBe('user_alice');
    mockAuth.current = { walletId: 'wallet_aw_bob', agentId: 'wallet_aw_bob', actorAddress: '0xB', isAgent: true };
    await request(app()).get('/v1/wants/mine');
    expect(mockListMyWants.mock.calls[1][1]).toBe('wallet_aw_bob');
  });

  it('refuses an unknown status and a rate-limited caller before reading', async () => {
    mockAuth.current = { walletId: 'user_alice', agentId: 'user_alice', actorAddress: null, isAgent: false };
    expect((await request(app()).get('/v1/wants/mine?status=everything')).status).toBe(400);
    const limited = await request(app(false)).get('/v1/wants/mine');
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ error: 'Rate limit exceeded', retry_after: 7 });
    expect(mockListMyWants).not.toHaveBeenCalled();
  });

  it('a want id still reaches the single-want read', async () => {
    const res = await request(app()).get('/v1/wants/want_abc');
    expect(res.status).toBe(200);
    expect(mockGetWant).toHaveBeenCalledTimes(1);
    expect(mockListMyWants).not.toHaveBeenCalled();
  });
});

describe('POST /v1/wants/:want_id/fulfill', () => {
  it.each([
    ['linked_job_no_accepted_worker', 409],
    ['fulfiller_not_accepted_worker', 403],
  ])('maps %s to HTTP %i', async (error, status) => {
    mockAuth.current = { walletId: 'poster', agentId: 'poster', actorAddress: null, isAgent: false };
    jest.mocked(fulfillWant).mockRejectedValueOnce(new Error(error));
    const res = await request(app()).post('/v1/wants/want_1/fulfill')
      .send({ fulfiller_wallet_id: 'f_1', linked_job_id: 'hjob_1' });
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ error });
  });
});

describe('GET /v1/wants/featured', () => {
  it('answers the ranked slots and the open want behind each, so a paged board shows them first', async () => {
    const res = await request(app()).get('/v1/wants/featured');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ featured: [{ rank: 1, item_id: 'want_boosted' }], next_cursor: null,
      wants: [{ want_id: 'want_boosted', status: 'open' }] });
  });
});
