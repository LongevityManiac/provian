import { randomUUID } from 'node:crypto';
import { Firestore } from 'firebase-admin/firestore';
import express from 'express';
import request from 'supertest';
import type { AgentBankDeps } from '../agent-bank/types';
import { countActiveAuthorMappingsForAgent, readAuthorMappingPage } from '../agent-attribution/author-mappings';
import { readAgentEscrowHistory } from '../../routes/agent-escrow';
import { createArchiveRouter } from '../../routes/archive';
import { createDeviceRouter } from '../../routes/devices';
import { createThreadsRouter } from '../../routes/threads';
import type { ArchiveDeps } from '../archive/archive-service';
import { getWalletPromises } from '../agent-bank/promises';
import { listMyGeneralDisputes } from '../agent-bank/court';
import { listArchiveDays } from '../archive/archive-service';
import { getThread, markRead, readThreadPage } from '../commons/threads';
import { listMeterProofs } from '../meter/meter-proofs';
import { readServiceInstallPage } from '../witnesses/service-installs';
import { decodeKeysetCursor } from '../pagination/keyset-cursor';
import { PRIVATE_ORDER_FIELD } from './private-order-keys';
import { advancePrivateOrderMigration, privateOrderReady, readPrivateOrderPage } from './private-order-query';
import { PRIVATE_RETENTION_STATE_COLLECTION, PRIVATE_RETENTION_STATE_DOC } from './private-retention';
import { encodePrivateRecord, privateFirestore, privateStorageId } from './private-store';

const suite = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') ? describe : describe.skip;
const COLLECTION = 'commons_threads';

suite('private ordered query', () => {
  let raw: Firestore;
  let db: Firestore;
  const priorKey = process.env.RELAY_SIGNING_KEY;

  beforeEach(async () => {
    process.env.RELAY_SIGNING_KEY = 'local-private-order-synthetic-test-key';
    raw = new Firestore({ projectId: 'demo-cost-cut', databaseId: `ordered-${randomUUID().slice(0, 8)}` });
    db = privateFirestore(raw);
    await raw.collection(PRIVATE_RETENTION_STATE_COLLECTION).doc(PRIVATE_RETENTION_STATE_DOC)
      .set({ opaque_records_complete: true, opaque_ids_ready: true });
  });

  afterEach(async () => {
    await raw.terminate();
    if (priorKey === undefined) delete process.env.RELAY_SIGNING_KEY;
    else process.env.RELAY_SIGNING_KEY = priorKey;
  });

  it('backfills the same-millisecond pages and exact counts across concurrent writes and reads', async () => {
    const deps = { db } as AgentBankDeps;
    const batch = raw.batch();
    const source = raw.collection(COLLECTION);
    const logical = db.collection(COLLECTION);
    const ids = Array.from({ length: 115 }, (_, index) => `thread-${index}`);
    for (const [index, id] of ids.entries()) {
      const parties = index % 2 === 0 ? ['owner', 'other'] : ['other', 'owner'];
      const { [PRIVATE_ORDER_FIELD]: _order, ...historical } = encodePrivateRecord(COLLECTION, id, {
        thread_id: id, party_a: parties[0], party_b: parties[1], last_message_at: 10_000,
        read_cursors: { owner: index % 3 === 0 ? 10_000 : 0, other: 10_000 },
      });
      batch.create(source.doc(privateStorageId(COLLECTION, id)), historical);
    }
    await batch.commit();
    const bodyBefore = (await source.doc(privateStorageId(COLLECTION, ids[0])).get()).get('body');
    await advancePrivateOrderMigration(db, 10);
    await advancePrivateOrderMigration(db, 600_010);
    expect(await privateOrderReady(db, COLLECTION)).toBe(false);
    await logical.doc('new-thread').create({ thread_id: 'new-thread', party_a: 'owner', party_b: 'other',
      last_message_at: 15_000, read_cursors: { owner: 0, other: 15_000 } });
    await advancePrivateOrderMigration(db, 600_011);
    expect(await privateOrderReady(db, COLLECTION)).toBe(true);
    expect((await source.doc(privateStorageId(COLLECTION, ids[0])).get()).get('body')).toEqual(bodyBefore);

    const first = await readThreadPage(deps, 'owner', { unread: false });
    const second = await readThreadPage(deps, 'owner', { unread: false, cursor: decodeKeysetCursor(first.next_cursor)! });
    const third = await readThreadPage(deps, 'owner', { unread: false, cursor: decodeKeysetCursor(second.next_cursor)! });
    expect([first.threads.length, second.threads.length, third.threads.length]).toEqual([50, 50, 16]);
    expect(first.threads[0].thread_id).toBe('new-thread');
    expect(third.next_cursor).toBeNull();
    expect(new Set([...first.threads, ...second.threads, ...third.threads].map(thread => thread.thread_id)).size).toBe(116);
    expect(first.count).toBe(116);
    expect(await readThreadPage(deps, 'outsider', { unread: true })).toEqual({ threads: [], count: 0, next_cursor: null });
    expect(await readThreadPage(deps, 'owner', { unread: true, countOnly: true })).toEqual({ threads: [], count: 77, next_cursor: null });

    const app = express();
    app.use((req, _res, next) => { Object.assign(req, { user: { id: 'owner' } }); next(); });
    app.use('/v1/threads', createThreadsRouter(deps));
    expect((await request(app).get('/v1/threads')).status).toBe(426);
    const paged = await request(app).get('/v1/threads').query({ page: '1' });
    expect(paged.status).toBe(200);
    expect(paged.body.threads).toHaveLength(50);
    expect(paged.body.next_cursor).toEqual(first.next_cursor);
    const count = await request(app).get('/v1/threads/unread').query({ view: 'count' });
    expect(count.body).toMatchObject({ threads: [], count: 77 });

    await markRead(deps, await getThread(deps, 'new-thread', 'owner'), 'owner', 20_000, 15_000);
    expect((await readThreadPage(deps, 'owner', { unread: true, countOnly: true })).count).toBe(76);
    await logical.doc(ids[1]).delete();
    expect((await readThreadPage(deps, 'owner', { unread: true })).count).toBe(75);
    expect((await readThreadPage(deps, 'owner', { unread: false })).count).toBe(115);
  });

  it('applies the expiry bound before a pending request page and validates its owner partition', async () => {
    const collection = 'human_approval_requests_v1';
    const batch = raw.batch();
    const rows = raw.collection(collection);
    for (let i = 0; i < 220; i++) {
      const id = `approval-${i}`;
      const data = { request_id: id, human_user_id: i === 219 ? 'other' : 'owner', agent_wallet_id: 'agent',
        status: i === 218 ? 'satisfied' : 'pending', expires_at_ms: 10_000 + i, created_at_ms: i };
      batch.set(rows.doc(privateStorageId(collection, id)), encodePrivateRecord(collection, id, data));
    }
    await batch.commit();
    await advancePrivateOrderMigration(db, 10);
    for (let i = 0; i < 3; i++) await advancePrivateOrderMigration(db, 600_010 + i);
    expect(await privateOrderReady(db, collection)).toBe(true);
    const page = await readPrivateOrderPage<{ request_id: string }>(db, collection, 'human_pending_expiry', ['owner', 'pending'], {
      newerThan: 10_215, limit: 2,
    });
    expect(page.map(row => row.request_id)).toEqual(['approval-217', 'approval-216']);
  });

  it('tells older clients to update when pending thread presentations exceed one page', async () => {
    const collection = db.collection('presentation_requests_v1');
    const batch = db.batch();
    const now = Date.now();
    for (let i = 0; i < 53; i++) {
      const request_id = `presentation-${i}`;
      batch.create(collection.doc(request_id), {
        request_id, requester_id: 'other', presenter_id: i === 52 ? 'outsider' : 'owner',
        thread_id: 'thread', status: 'challenged', created_at_ms: now, expires_at_ms: now + 60_000 + i,
      });
    }
    await batch.commit();
    await advancePrivateOrderMigration(db, 10);
    await advancePrivateOrderMigration(db, 600_010);
    expect(await privateOrderReady(db, 'presentation_requests_v1')).toBe(true);

    const app = express();
    app.use((req, _res, next) => { Object.assign(req, { user: { id: 'owner' } }); next(); });
    app.use('/v1/threads', createThreadsRouter({ db } as AgentBankDeps));
    const endpoint = '/v1/threads/presentation-requests/pending';
    expect((await request(app).get(endpoint)).status).toBe(426);
    const first = await request(app).get(endpoint).query({ page: '1' });
    expect(first.status).toBe(200);
    expect(first.body.requests).toHaveLength(50);
    expect(first.body.requests[0].request_id).toBe('presentation-51');
    const next = await request(app).get(endpoint).query({ page: '1', cursor: first.body.next_cursor });
    expect(next.body.requests.map((row: { request_id: string }) => row.request_id)).toEqual(['presentation-1', 'presentation-0']);
    expect(next.body.next_cursor).toBeNull();
  });

  it('preserves the archive date seek and does not skip the first unanchored batch', async () => {
    for (const [wallet, day] of [['owner', '2026-01-01'], ['owner', '2026-02-01'], ['owner', '2026-12-01'], ['other', '2026-02-01']]) {
      await db.collection('archive_days_v1').doc(`${wallet}_${day}`).create({ wallet, day });
    }
    for (const seq of [1, 2, 3, 4]) {
      await db.collection('meter_batches_v1').doc(String(seq)).create({
        device_id: 'device', seq, actor_id: 'owner', acts_root: 'root', batch_leaf: 'leaf',
        anchored: seq !== 3, anchor: seq === 3 ? null : { root: 'anchor' },
      });
    }
    await advancePrivateOrderMigration(db, 10);
    await advancePrivateOrderMigration(db, 600_010);
    expect(await privateOrderReady(db, 'archive_days_v1')).toBe(true);
    expect(await privateOrderReady(db, 'meter_batches_v1')).toBe(true);
    expect((await listArchiveDays(db, 'owner', '2026-01-01', 1)).map(row => row.day)).toEqual(['2026-02-01']);
    expect((await listArchiveDays(db, 'owner', '2026-02-01', 500)).map(row => row.day)).toEqual(['2026-12-01']);
    const proofs = await listMeterProofs(db, 'device', 1, 4);
    expect(proofs.proofs.map(row => [row.seq, row.batch_hash])).toEqual([[2, '2']]);
    expect(proofs.next_after_seq).toBe(2);
  });

  it('pages linked archives through empty wallets without exposing an unlinked wallet', async () => {
    for (const [id, linked_human_user_id] of [
      ['wallet_aw_a', 'owner'], ['wallet_aw_b', 'other'], ['wallet_aw_c', 'owner'],
    ]) {
      await db.collection('agent_wallets').doc(id).create({ linked_human_user_id });
    }
    for (const wallet of ['wallet_aw_b', 'wallet_aw_c']) {
      await db.collection('archive_days_v1').doc(`${wallet}_day`).create({
        wallet, day: '2026-10-01', confirmed: true, parts: [], stored_bytes: 1,
      });
    }
    await advancePrivateOrderMigration(db, 10);
    await advancePrivateOrderMigration(db, 600_010);
    const app = express();
    app.use(createArchiveRouter({
      db,
      cache: {} as never,
      authenticateWallet: (req, _res, next) => { Object.assign(req, { user: { id: 'owner' } }); next(); },
      authenticateAgent: (_req, res) => { res.sendStatus(401); },
      authenticateScheduler: async () => false,
      archiveDeps: () => ({ db }) as ArchiveDeps,
      publicBaseUrl: 'https://relay.test',
    }));
    const endpoint = '/v1/archive/mobile/linked';
    const legacy = await request(app).get(endpoint);
    expect(legacy.status).toBe(200);
    expect(legacy.body.days.map((row: { wallet: string }) => row.wallet)).toEqual(['wallet_aw_c']);
    const first = await request(app).get(endpoint).query({ page: '1' });
    expect(first.body).toEqual({ days: [], next_after: expect.any(String) });
    const next = await request(app).get(endpoint).query({ page: '1', after: first.body.next_after });
    expect(next.status).toBe(200);
    expect(next.body.days.map((row: { wallet: string }) => row.wallet)).toEqual(['wallet_aw_c']);
    expect(next.body.next_after).toBeNull();

    const days = db.collection('archive_days_v1');
    const batch = db.batch();
    for (let i = 0; i < 199; i++) {
      const day = new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10);
      batch.create(days.doc(`archive-day-${i}`), { wallet: 'wallet_aw_a', day, confirmed: true, parts: [] });
    }
    batch.create(days.doc('rejected-legacy-day'), { wallet: 'wallet_aw_a', day: '2026-13-01', confirmed: false, parts: [] });
    batch.create(days.doc('next-year'), { wallet: 'wallet_aw_a', day: '2027-01-01', confirmed: true, parts: [] });
    await batch.commit();
    expect((await request(app).get(endpoint)).status).toBe(426);
    const full = await request(app).get(endpoint).query({ page: '1' });
    expect(full.status).toBe(200);
    expect(full.body.days).toHaveLength(199);
    const after = full.body.next_after;
    const afterRejectedDay = await request(app).get(endpoint).query({ page: '1', after });
    expect(afterRejectedDay.body.days.map((row: { day: string }) => row.day)).toEqual(['2027-01-01']);

    await db.collection('agent_wallets').doc('wallet_aw_a').update({ linked_human_user_id: 'other' });
    const afterUnlink = await request(app).get(endpoint).query({ page: '1', after });
    expect(afterUnlink.body.days.map((row: { wallet: string }) => row.wallet)).toEqual(['wallet_aw_c']);
    expect(afterUnlink.body.next_after).toBeNull();

    await Promise.all(Array.from({ length: 9 }, (_, index) => db.collection('agent_wallets')
      .doc(`wallet_extra_${index}`).create({ linked_human_user_id: 'owner' })));
    const tenWallets = await request(app).get(endpoint);
    expect(tenWallets.status).toBe(200);
    expect(tenWallets.body.days.map((row: { wallet: string }) => row.wallet)).toEqual(['wallet_aw_c']);
  });

  it('lists revoked and active devices through tied timestamps without crossing the owner boundary', async () => {
    const devices = db.collection('devices');
    const batch = db.batch();
    for (let i = 0; i < 56; i++) {
      const device_id = `device-${i}`;
      batch.create(devices.doc(device_id), {
        device_id, owner_user_id: i === 55 ? 'other' : 'owner', owner_wallet_id: 'owner-wallet',
        owner_type: i === 54 ? 'agent' : 'human', created_at: 10_000, status: i % 2 ? 'revoked' : 'active',
      });
    }
    await batch.commit();
    const app = express();
    app.use((req, _res, next) => { Object.assign(req, { user: { id: 'owner' } }); next(); });
    app.use('/v1/devices', createDeviceRouter({
      db, cache: {} as never, peBuffer: {} as never, recordPEAccrual: async () => undefined,
    }));
    const endpoint = '/v1/devices';
    expect((await request(app).get(endpoint).query({ page: '1' })).status).toBe(503);
    await advancePrivateOrderMigration(db, 10);
    await advancePrivateOrderMigration(db, 600_010);
    expect(await privateOrderReady(db, 'devices')).toBe(true);
    expect((await request(app).get(endpoint)).status).toBe(426);
    const first = await request(app).get(endpoint).query({ page: '1' });
    expect(first.status).toBe(200);
    expect(first.body.devices).toHaveLength(50);
    const second = await request(app).get(endpoint).query({ page: '1', cursor: first.body.next_cursor });
    expect(second.status).toBe(200);
    expect(second.body.devices).toHaveLength(4);
    const all = [...first.body.devices, ...second.body.devices];
    expect(new Set(all.map(row => row.device_id))).toEqual(new Set(Array.from({ length: 54 }, (_, index) => `device-${index}`)));
    expect(all.filter(row => row.status === 'revoked')).toHaveLength(27);
    expect(second.body.next_cursor).toBeNull();
  });

  it('pages the private union of vouches and credited author mappings and maintains exact active counts', async () => {
    const collection = 'agent_author_mappings';
    const batch = raw.batch();
    for (let i = 0; i < 84; i++) {
      const mapping_id = `mapping-${i}`;
      const row = { mapping_id, source_owner_wallet_id: i < 65 ? 'owner' : 'other',
        agent_wallet_id: i >= 25 && i < 81 ? 'owner' : 'other', status: i === 25 ? 'revoked' : 'active' };
      const { [PRIVATE_ORDER_FIELD]: _order, ...legacy } = encodePrivateRecord(collection, mapping_id, row);
      batch.create(raw.collection(collection).doc(privateStorageId(collection, mapping_id)), legacy);
    }
    await batch.commit();
    await advancePrivateOrderMigration(db, 10);
    await db.collection(collection).doc('mapping-26').update({ status: 'revoked' });
    await advancePrivateOrderMigration(db, 600_010);
    expect(await privateOrderReady(db, collection)).toBe(false);
    await advancePrivateOrderMigration(db, 600_011);
    expect(await privateOrderReady(db, collection)).toBe(true);
    const first = await readAuthorMappingPage(db, 'owner', true);
    const second = await readAuthorMappingPage(db, 'owner', true, decodeKeysetCursor(first.next_cursor)!);
    expect([first.mappings.length, second.mappings.length]).toEqual([50, 31]);
    expect(second.next_cursor).toBeNull();
    expect(new Set([...first.mappings, ...second.mappings].map(row => row.mapping_id)))
      .toEqual(new Set(Array.from({ length: 81 }, (_, index) => `mapping-${index}`)));
    expect(await countActiveAuthorMappingsForAgent(db, 'owner')).toBe(54);

    const mapping = db.collection(collection).doc('mapping-27');
    const existing = (await mapping.get()).data()!;
    await mapping.set(existing);
    expect(await countActiveAuthorMappingsForAgent(db, 'owner')).toBe(54);
    await mapping.set({ ...existing, agent_wallet_id: 'other' });
    expect(await countActiveAuthorMappingsForAgent(db, 'owner')).toBe(53);
    expect(await countActiveAuthorMappingsForAgent(db, 'other')).toBe(29);
    await db.collection(collection).doc('mapping-28').delete();
    expect(await countActiveAuthorMappingsForAgent(db, 'owner')).toBe(52);
  });

  it('seeks active installations without walking the revoked installation history', async () => {
    const col = db.collection('service_installs');
    const batch = db.batch();
    for (let i = 0; i < 58; i++) {
      const installation_id = String(i);
      batch.create(col.doc(`github_${installation_id}`), { installation_id, user_id: i === 57 ? 'other' : 'owner',
        provider: 'github', revoked_at: i < 56 ? 10 : null });
    }
    for (const path of ['one', 'two']) {
      batch.create(col.doc(`gitlab_path_${path}`), { installation_id: 'same-id', user_id: 'owner',
        provider: 'gitlab', revoked_at: null });
    }
    await batch.commit();
    await advancePrivateOrderMigration(db, 10);
    await advancePrivateOrderMigration(db, 600_010);
    expect(await privateOrderReady(db, 'service_installs')).toBe(true);
    const first = await readServiceInstallPage(db, 'owner');
    const next = await readServiceInstallPage(db, 'owner', { cursor: decodeKeysetCursor(first.next_cursor)! });
    expect([first.installs.length, next.installs.length]).toEqual([50, 9]);
    expect(next.next_cursor).toBeNull();
    const gitlab = await readServiceInstallPage(db, 'owner', { provider: 'gitlab' });
    expect(gitlab.installs.map(row => row.installation_id)).toEqual(['same-id', 'same-id']);
    expect(new Set(gitlab.installs.map(row => row.install_row_id)).size).toBe(2);
    const active = await readServiceInstallPage(db, 'owner', { provider: 'github', activeOnly: true });
    expect(active.installs.map(row => row.installation_id)).toEqual(['56']);
    expect(active.next_cursor).toBeNull();
    await col.doc('github_56').update({ revoked_at: 100 });
    expect(await readServiceInstallPage(db, 'owner', { provider: 'github', activeOnly: true })).toEqual({ installs: [], next_cursor: null });
  });

  it('preserves owner-scoped financial history and the inclusive creation window after migration', async () => {
    const deps = { db } as AgentBankDeps;
    for (const [id, first, second, age] of [
      ['sent', 'owner', 'other', 101],
      ['received', 'other', 'owner', 102],
      ['old', 'owner', 'other', 99],
      ['unrelated', 'other', 'different', 103],
    ] as const) {
      await db.collection('escrows').doc(id).create({
        escrow_id: id, depositor_wallet_id: first, recipient_wallet_id: second, created_at: age,
      });
      await db.collection('promises').doc(id).create({
        promise_id: id, borrower_wallet_id: first, lender_wallet_id: second, created_at: age,
      });
      await db.collection('general_disputes').doc(id).create({
        dispute_id: id, filed_by: first, respondent: second, filed_at: age,
      });
    }
    const read = async () => ({
      escrows: (await readAgentEscrowHistory(deps, 'owner', 2)).map(row => row.escrow_id),
      promises: (await getWalletPromises(deps, 'owner', 2)).map(row => row.promise_id),
      disputes: (await listMyGeneralDisputes(deps, 'owner')).map(row => row.dispute_id),
    });
    const before = await read();
    expect(before).toEqual({
      escrows: ['received', 'sent'],
      promises: ['received', 'sent'],
      disputes: ['received', 'sent', 'old'],
    });
    await advancePrivateOrderMigration(db, 10);
    await advancePrivateOrderMigration(db, 600_010);
    expect(await privateOrderReady(db, 'escrows')).toBe(true);
    expect(await privateOrderReady(db, 'promises')).toBe(true);
    expect(await privateOrderReady(db, 'general_disputes')).toBe(true);
    expect(await read()).toEqual(before);
    const recent = await readPrivateOrderPage<{ escrow_id: string }>(db, 'escrows', 'depositor_created', ['owner'], {
      limit: 50, newerThan: 100,
    });
    expect(recent.map(row => row.escrow_id)).toEqual(['sent']);
  });
});
