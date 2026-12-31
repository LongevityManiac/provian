import express from 'express';
import request from 'supertest';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { ERC8004_VALIDATIONS_COLLECTION, type ValidationRow } from '../core/erc8004/validations';
import { createPublicValidationsRouter } from './erc8004-validations';

const HASH = '0x' + 'ab'.repeat(32);
const BYTES = '{"answer":{"met":true,"question":"Zoë: at least 1"},"provian_jws":"a.b.c"}';
const row: ValidationRow = { request_hash: HASH, request_json: '{"schema":"x"}', erc8004_agent_id: '7', question: { field: 'work.total', op: 'gte', threshold: 1 },
  wallet_id: 'wallet_aw_private', created_at: 1, status: 'answered', answer_json: BYTES, answer_hash: '0x' + '1'.repeat(64), response: 100, answered_at: 5,
  presentation: { token_sha256: 't', burn_id: 'burn-private', burn_tx: '0xburntx', burn_amount_atomic: '15', met: true, standing: {} } };

function app(change: Partial<ValidationRow> = {}, cache = { checkRateLimit: async () => ({ allowed: true }) }) {
  const fake = createFakeFirestore();
  fake.store.set(`${ERC8004_VALIDATIONS_COLLECTION}/${HASH}`, { ...row, ...change });
  return express().use('/v1/validations', createPublicValidationsRouter({ db: fake as unknown as Firestore, cache, env: {} as NodeJS.ProcessEnv }));
}

describe('the public answer', () => {
  it('serves the exact signed bytes to a program and the page to a browser', async () => {
    for (const accept of ['*/*', 'application/json']) {
      const res = await request(app()).get(`/v1/validations/${HASH}`).set('Accept', accept);
      expect(res.status).toBe(200);
      expect(res.text).toBe(BYTES);
    }
    const page = await request(app()).get(`/v1/validations/${HASH}`).set('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe(`https://provian.ai/validations/?id=${HASH}`);
    expect(page.headers.vary).toContain('Accept');
  });
  it('RED: a signed but unposted answer is not served, and no wallet or burn id ever is', async () => {
    const res = await request(app({ status: 'presented' })).get(`/v1/validations/${HASH}`);
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('provian_jws');
    const status = await request(app()).get(`/v1/validations/${HASH}/status`);
    expect(status.body).toMatchObject({ status: 'answered', response: 100, agent_id: '7' });
    expect(status.text).not.toMatch(/private|burntx/);
  });
  it('stays readable when the rate limiter is down, and refuses an unknown or malformed hash', async () => {
    const down = { checkRateLimit: async () => { throw new Error('redis'); } };
    expect((await request(app({}, down)).get(`/v1/validations/${HASH}`)).status).toBe(200);
    expect((await request(app()).get(`/v1/validations/0x${'cd'.repeat(32)}`)).status).toBe(404);
    expect((await request(app()).get('/v1/validations/..%2Fx')).status).toBe(404);
  });
});
