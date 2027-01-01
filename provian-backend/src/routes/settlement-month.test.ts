import express from 'express';
import request from 'supertest';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { SettlementMonthPending } from '../core/recourse/calendar-month';
import { OperatorRefusal, runSettlement } from '../core/pvt/settlement/operator-runtime';
import { createPvt9OperationsRouter, SETTLEMENT_RUN_PATH, SETTLEMENT_GENESIS_RUN_PATH } from './pvt9-operations';
import { createPayoutRouter } from './payout';

jest.mock('../core/pvt/settlement/operator-runtime', () => ({
  ...jest.requireActual('../core/pvt/settlement/operator-runtime'),
  runSettlement: jest.fn(),
  summarizeSettlementRun: () => ({}),
}));
const run = jest.mocked(runSettlement);
const sweep = '/v1/internal/scheduler/payout-sweep';
const collection = 'pvt_settlement_month_wait_v1';
const wakeups = (fake: ReturnType<typeof createFakeFirestore>) =>
  [...fake.store.keys()].filter(key => !['meter_pending_index_coverage_v1/first_records', 'agent_earnings_v1/cursor'].includes(key)).length;
function server(db: Firestore, authorized = true) {
  const app = express();
  app.use(express.json());
  const auth = { db, authenticateScheduler: async () => authorized };
  app.use(createPvt9OperationsRouter(auth));
  app.use(createPayoutRouter({ ...auth, authenticateAgent: jest.fn(), authenticateWallet: jest.fn(),
    publicBaseUrl: 'https://example.invalid', payoutDeps: () => null }));
  return request(app);
}
function completed(lane: string) {
  return { lane, dryRun: false, standardLaneAdmission: {admitted:true},
    settlement: { outcome:'completed', stopReason:'backlog_exhausted' } } as Awaited<ReturnType<typeof runSettlement>>;
}
beforeEach(() => { run.mockReset(); });

it.each(['standard','genesis','both'] as const)('persists only %s scope, waits across restart and completes once', async lane => {
  const fake = createFakeFirestore();
  const db = fake as unknown as Firestore;
  const path = lane === 'genesis' ? SETTLEMENT_GENESIS_RUN_PATH : SETTLEMENT_RUN_PATH;
  run.mockRejectedValue(new SettlementMonthPending());
  for (let i=0;i<2;i++) {
    await server(db).post(path).send({ lane: lane === 'genesis' ? 'standard' : lane }).expect(202, { deferred:'settlement_month_pending',lane });
  }
  expect(wakeups(fake)).toBe(1);
  await server(db,false).post(sweep).expect(403);
  expect(run).toHaveBeenCalledTimes(2);
  await server(db).post(sweep).expect(200);
  run.mockRejectedValueOnce(new OperatorRefusal('settlement_run_in_progress','busy'));
  await server(db).post(sweep).expect(200);
  expect(wakeups(fake)).toBe(1);
  run.mockResolvedValue(completed(lane));
  await server(db).post(sweep).expect(200);
  await server(db).post(sweep).expect(200);
  expect(run).toHaveBeenCalledTimes(5);
  expect(wakeups(fake)).toBe(0);
  for (const [options] of run.mock.calls) {
    expect(options).toMatchObject({lane,dryRun:false});
    expect(options.payee).toBeUndefined();
  }
});

it('preserves a daily run when the sweep already has the signer', async () => {
  const fake = createFakeFirestore();
  const db = fake as unknown as Firestore;
  run.mockRejectedValueOnce(new OperatorRefusal('settlement_run_in_progress', 'busy'));
  await server(db).post(SETTLEMENT_RUN_PATH).send({lane:'standard'}).expect(202);
  expect(wakeups(fake)).toBe(1);
  run.mockResolvedValueOnce(completed('standard'));
  await server(db).post(sweep).expect(200);
  await server(db).post(sweep).expect(200);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1][0]).toMatchObject({lane:'standard',dryRun:false});
  expect(run.mock.calls[1][0].firstRecords).toBeUndefined();
  expect(wakeups(fake)).toBe(0);
});

it('never turns a dry run, auth failure, stale ticket or failed persistence into a scheduled wakeup', async () => {
  const fake = createFakeFirestore({failTxnWriteTo:collection});
  const db = fake as unknown as Firestore;
  await server(db,false).post(SETTLEMENT_RUN_PATH).expect(403);
  expect(run).not.toHaveBeenCalled();
  run.mockRejectedValueOnce(new SettlementMonthPending());
  await server(db).post(SETTLEMENT_RUN_PATH).send({dryRun:true}).expect(500, {error:'settlement_run_failed'});
  run.mockRejectedValueOnce(new Error('recourse_settlement_execution_stale'));
  await server(db).post(SETTLEMENT_RUN_PATH).expect(500, {error:'settlement_run_failed'});
  run.mockRejectedValueOnce(new SettlementMonthPending());
  await server(db).post(SETTLEMENT_RUN_PATH).expect(500, {error:'settlement_wait_not_saved',alarm:true});
  expect(wakeups(fake)).toBe(0);
});

it('honors the live worker, recovers an abandoned wakeup and refuses corrupted scope', async () => {
  const fake = createFakeFirestore();
  const db = fake as unknown as Firestore;
  const key = collection+'/standard';
  const running = {lane:'standard',since:1,until:Date.now()+60000,worker:'prior'};
  fake.store.set(key,running);
  await server(db).post(sweep).expect(200);
  fake.store.set(key,{...running,lane:'both',until:2});
  await server(db).post(sweep).expect(500);
  expect(run).not.toHaveBeenCalled();
  fake.store.set(key,{...running,until:2});
  run.mockResolvedValueOnce(completed('standard'));
  await server(db).post(sweep).expect(200);
  expect(run).toHaveBeenCalledTimes(1);
  expect(wakeups(fake)).toBe(0);
});

it.each(['genesis', 'standard', 'both'] as const)('retains %s scope across unreadable cursor evidence and alarms until recovery', async lane => {
  const fake = createFakeFirestore(), db = fake as unknown as Firestore;
  const alarm = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const unavailable: ReturnType<typeof completed> = { ...completed(lane), settlement: {
      ...completed(lane).settlement!, outcome: 'stopped', stopReason: 'cursor_evidence_unavailable',
    }};
    run.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(unavailable).mockResolvedValueOnce(completed(lane));
    const path = lane === 'genesis' ? SETTLEMENT_GENESIS_RUN_PATH : SETTLEMENT_RUN_PATH;
    await server(db).post(path).send({ lane }).expect(202, { deferred: 'cursor_evidence_unavailable', lane, alarm: true });
    expect(wakeups(fake)).toBe(1);
    await server(db).post(sweep).expect(200);
    expect(fake.store.get(collection + '/' + lane)).toMatchObject({ lane, worker: null, until: 0 });
    expect(alarm.mock.calls.filter(([message]) => String(message).includes('SCHEDULED ALARM'))).toHaveLength(2);
    await server(db).post(sweep).expect(200);
    await server(db).post(sweep).expect(200);
    expect(wakeups(fake)).toBe(0);
    expect(run.mock.calls.map(([v]) => v.lane)).toEqual([lane, lane, lane]);
  } finally { alarm.mockRestore(); }
});

it('alarms once on a stopped cycle without consuming the daily retry budget or starving another lane', async () => {
  const db = createFakeFirestore() as unknown as Firestore;
  run.mockRejectedValue(new SettlementMonthPending());
  await server(db).post(SETTLEMENT_GENESIS_RUN_PATH).expect(202);
  await server(db).post(SETTLEMENT_RUN_PATH).send({lane:'standard'}).expect(202);
  run.mockResolvedValueOnce({...completed('genesis'),settlement:{
    ...completed('genesis').settlement!,outcome:'stopped',stopReason:'resumption_abort',
  }}).mockResolvedValueOnce(completed('standard'));
  await server(db).post(sweep).expect(500);
  expect(run.mock.calls.map(([v])=>v.lane)).toEqual(['genesis','standard','genesis','standard']);
  await server(db).post(sweep).expect(200);
  expect(run).toHaveBeenCalledTimes(4);
});

const emulatorTest = process.env.FIRESTORE_EMULATOR_HOST ? it : it.skip;
emulatorTest('two concurrent authenticated sweeps and a repeated deferral share one worker', async () => {
  const admin = await import('firebase-admin');
  const instance = admin.initializeApp({ projectId:'demo-meter' },'month-retry');
  const db = instance.firestore();
  const path = SETTLEMENT_GENESIS_RUN_PATH;
  let release!: () => void;
  const block = new Promise<void>(resolve => { release=resolve; });
  let enter!: () => void;
  const started = new Promise<void>(resolve => { enter=resolve; });
  try {
    run.mockRejectedValueOnce(new SettlementMonthPending());
    await server(db).post(path).expect(202);
    run.mockImplementationOnce(async () => {
      enter();
      await block;
      return completed('genesis');
    });
    const first = server(db).post(sweep).expect(200).then(() => {});
    await started;
    run.mockRejectedValueOnce(new SettlementMonthPending());
    await server(db).post(path).expect(202);
    await server(db).post(sweep).expect(200);
    release();
    await first;
    await server(db).post(sweep).expect(200);
    expect(run).toHaveBeenCalledTimes(3);
    expect((await db.collection(collection).doc('genesis').get()).exists).toBe(false);
  } finally {
    release();
    await instance.delete();
  }
},30000);
