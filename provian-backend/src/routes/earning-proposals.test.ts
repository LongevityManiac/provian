import express from 'express';
import request from 'supertest';
import type { Firestore } from 'firebase-admin/firestore';
import type { AgentBankDeps } from '../core/agent-bank/types';
import { createFakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { RUNTIME_READ_MODEL_COLLECTION } from '../core/pvt/runtime-read-model';
import { RUNTIME_READ_MODEL_PAGES_COLLECTION } from '../core/pvt/runtime-read-model-pages';
import { createEarningProposalRouter } from './earning-proposals';

it('serves one published page per request and rejects a cursor from a different generation', async () => {
  const fake = createFakeFirestore();
  const db = fake as unknown as Firestore;
  const generation = 'f1b22480-62d9-4c14-a161-27805f1df9e4';
  const field = 'earning_type_projection';
  fake.store.set(`${RUNTIME_READ_MODEL_COLLECTION}/current`, {
    pages: { generation, fields: { [field]: { page_count: 2, item_count: 3 } } },
    [field]: { counts: { live: 2, queued: 1 }, generated_at_ms: 1200 },
  });
  const live = [{ action_type: 'build', status: 'live' }, { action_type: 'read', status: 'live' }];
  const queued = [{ action_type: 'review', status: 'queued' }];
  [live, queued].forEach((rows, index) => fake.store.set(
    `${RUNTIME_READ_MODEL_PAGES_COLLECTION}/${generation}:${field}:${index}`, { items_json: JSON.stringify(rows) },
  ));
  const app = express();
  app.use(createEarningProposalRouter({ db, cache: { checkRateLimit: async () => ({ allowed: true }) } } as unknown as AgentBankDeps));

  const first = await request(app).get('/earning-proposals').query({ status: 'queued' }).expect(200);
  expect(first.body).toMatchObject({ types: [], count: 1, next_cursor: `${generation}:1` });
  const second = await request(app).get('/earning-proposals').query({ status: 'queued', cursor: first.body.next_cursor }).expect(200);
  expect(second.body).toMatchObject({ types: queued, count: 1, next_cursor: null });
  await request(app).get('/earning-proposals').query({ cursor: '00000000-0000-0000-0000-000000000000:1' }).expect(409);
  await request(app).get('/earning-proposals').query({ cursor: `${generation}:999` }).expect(400);
});
