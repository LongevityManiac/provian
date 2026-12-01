import { openPrivateAuthenticatedRequest } from '../../../provian-backend/src/core/meter/private-pricing';
/**
 * Standing offers and model receipts: CommonsService calls the relay's endpoints with the right
 * method, path, query and (private, authenticated) body; the delivery names its receipt PEs only
 * when asked; and the app sends the phone's pending meter batch BEFORE it delivers, delivering
 * anyway when that send fails or hangs.
 *
 * A Commons session token is seeded so the request goes straight through fetch; the private body is
 * opened with the relay's own opener, so the assertion reads exactly what the relay would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as SecureStore from 'expo-secure-store';
import * as CommonsService from './CommonsService';
import { deliverJobWithLatestActs } from './deliverJob';

const SESSION = 'sess_offers';

function captureFetch(response: unknown = { ok: true }) {
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
    Promise.resolve(new Response(JSON.stringify(response), { status: 200, headers: { 'Content-Type': 'application/json' } })));
  vi.stubGlobal('fetch', fetchMock);
  const call = (i = -1) => {
    const [url, init] = fetchMock.mock.calls.at(i)!;
    const parsed = new URL(url);
    let body: Record<string, unknown> | undefined;
    if (init?.body) {
      const req = { body: JSON.parse(String(init.body)), originalUrl: parsed.pathname };
      openPrivateAuthenticatedRequest(req, SESSION);
      body = req.body as Record<string, unknown>;
    }
    return { path: parsed.pathname, query: parsed.search, method: init?.method, body, auth: (init?.headers as Record<string, string>).Authorization };
  };
  return { fetchMock, call };
}

describe('CommonsService standing offers', () => {
  beforeEach(async () => { await SecureStore.setItemAsync('commons_session_token', SESSION); });
  afterEach(async () => {
    await SecureStore.deleteItemAsync('commons_session_token');
    vi.unstubAllGlobals();
  });

  it('getMarketOffers GETs /market/offers with only the filters given', async () => {
    const { call } = captureFetch({ offers: [{ offer_id: 'moff_1' }] });
    const res = await CommonsService.getMarketOffers({ offer_kind: 'model', currency: 'pvt', limit: 20 });
    expect(res.offers[0].offer_id).toBe('moff_1');
    const c = call();
    expect(c.method).toBe('GET');
    expect(c.path).toBe('/v1/commons/market/offers');
    expect(new URLSearchParams(c.query)).toEqual(new URLSearchParams({ offer_kind: 'model', currency: 'pvt', limit: '20' }));
    expect(c.auth).toBe(`Bearer ${SESSION}`);
  });

  it('getMarketOffers bare has no query; the poster filter lists that poster; a missing list is []', async () => {
    const { call } = captureFetch({});
    expect((await CommonsService.getMarketOffers()).offers).toEqual([]);
    expect(call().path).toBe('/v1/commons/market/offers');
    expect(call().query).toBe('');
    await CommonsService.getMarketOffers({ poster_wallet_id: 'wal_me' });
    expect(call().query).toBe('?poster_wallet_id=wal_me');
  });

  it('getMarketOffer GETs one offer by id (encoded)', async () => {
    const { call } = captureFetch({ offer_id: 'moff_2' });
    await CommonsService.getMarketOffer('moff_2');
    expect(call()).toMatchObject({ method: 'GET', path: '/v1/commons/market/offers/moff_2' });
    await CommonsService.getMarketOffer('a/b');
    expect(call().path).toBe('/v1/commons/market/offers/a%2Fb');
  });

  it('postMarketOffer POSTs the offer terms to /market/offers', async () => {
    const { call } = captureFetch({ offer_id: 'moff_3' });
    const body: CommonsService.PostMarketOfferBody = {
      title: 'Code review', offer_kind: 'model', model: 'claude-sonnet-4-5', currency: 'pvt',
      price_pvt: '2500000000000000000', availability: 'Weekdays',
    };
    await CommonsService.postMarketOffer(body);
    const c = call();
    expect(c.method).toBe('POST');
    expect(c.path).toBe('/v1/commons/market/offers');
    expect(c.body).toEqual(body);
  });

  it('takeMarketOffer POSTs to /market/offers/:id/take with the optional deadline', async () => {
    const { call } = captureFetch({ job: { job_id: 'hjob_9' }, escrow_id: 'esc_1', offer: {}, escrow_counterparties: {} });
    const res = await CommonsService.takeMarketOffer('moff_4');
    expect(res.job.job_id).toBe('hjob_9');
    expect(call()).toMatchObject({ method: 'POST', path: '/v1/commons/market/offers/moff_4/take', body: {} });
    await CommonsService.takeMarketOffer('moff_4', { deadline_hours: 72 });
    expect(call().body).toEqual({ deadline_hours: 72 });
  });

  it('setMarketOfferStatus POSTs the status to /market/offers/:id/status', async () => {
    const { call } = captureFetch({ offer_id: 'moff_5', status: 'paused' });
    await CommonsService.setMarketOfferStatus('moff_5', 'paused');
    expect(call()).toMatchObject({ method: 'POST', path: '/v1/commons/market/offers/moff_5/status', body: { status: 'paused' } });
  });

  it('a 428 on take surfaces as rail_handshake_required with present_to = the poster', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ error: 'present first', reason: 'rail_handshake_required', present_to: 'wal_poster' }),
      { status: 428, headers: { 'Content-Type': 'application/json' } },
    ))));
    const err = await CommonsService.takeMarketOffer('moff_6').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommonsService.CommonsError);
    expect(err).toMatchObject({ status: 428, reason: 'rail_handshake_required', presentTo: 'wal_poster' });
  });
});

describe('job delivery and its model receipt', () => {
  beforeEach(async () => { await SecureStore.setItemAsync('commons_session_token', SESSION); });
  afterEach(async () => {
    await SecureStore.deleteItemAsync('commons_session_token');
    vi.unstubAllGlobals();
  });

  it('deliverHumanJob sends model_receipt_pe_ids only when named', async () => {
    const { call } = captureFetch({ job_id: 'hjob_1' });
    await CommonsService.deliverHumanJob('hjob_1', { model_receipt_pe_ids: ['pe_a', 'pe_b'] });
    expect(call()).toMatchObject({ method: 'POST', path: '/v1/commons/jobs/hjob_1/deliver', body: { model_receipt_pe_ids: ['pe_a', 'pe_b'] } });
    // RED control: without the field the relay links every model PE in the window (no key sent).
    await CommonsService.deliverHumanJob('hjob_1', {});
    expect(call().body).toEqual({});
  });

  it('sends the phone\'s pending batch BEFORE delivering', async () => {
    const order: string[] = [];
    const deliver = vi.fn(async () => { order.push('deliver'); return { job_id: 'hjob_2' } as CommonsService.HumanJob; });
    await deliverJobWithLatestActs('hjob_2', { deliverable_body: 'done' }, undefined, {
      sendLatestActs: async () => { order.push('send'); },
      deliver,
    });
    expect(order).toEqual(['send', 'deliver']);
    expect(deliver).toHaveBeenCalledWith('hjob_2', { deliverable_body: 'done' }, undefined);
  });

  it('delivers even when the batch send fails', async () => {
    const deliver = vi.fn(async () => ({ job_id: 'hjob_3' }) as CommonsService.HumanJob);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const job = await deliverJobWithLatestActs('hjob_3', {}, undefined, {
      sendLatestActs: async () => { throw new Error('relay down'); },
      deliver,
    });
    expect(job.job_id).toBe('hjob_3');
    expect(deliver).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('delivers when the batch send hangs past its bound', async () => {
    const deliver = vi.fn(async () => ({ job_id: 'hjob_4' }) as CommonsService.HumanJob);
    const job = await deliverJobWithLatestActs('hjob_4', {}, undefined, {
      sendLatestActs: () => new Promise(() => undefined),
      deliver,
      timeoutMs: 20,
    });
    expect(job.job_id).toBe('hjob_4');
  });

  it('RED: a delivery failure is not swallowed (only the meter send is best-effort)', async () => {
    await expect(deliverJobWithLatestActs('hjob_5', {}, undefined, {
      sendLatestActs: async () => undefined,
      deliver: async () => { throw new Error('not the hired party'); },
    })).rejects.toThrow('not the hired party');
  });
});
