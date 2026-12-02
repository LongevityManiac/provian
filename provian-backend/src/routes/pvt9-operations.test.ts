/**
 * The PVT9 settlement route has ONE way in: a verified scheduler or operator-service identity.
 * That identity fires a real run, or with {"dryRun": true} a read of what would settle. The
 * static admin key and the old body confirmation token are refused.
 *
 * `runSettlement` is mocked: it is the one function that would mint, so the route test
 * asserts WHICH request reaches it and with WHAT dryRun — never a real mint.
 */
import express from 'express';
import request from 'supertest';

const runSettlementMock = jest.fn();
jest.mock('../core/pvt/settlement/operator-runtime', () => {
  const actual = jest.requireActual('../core/pvt/settlement/operator-runtime');
  return {
    ...actual,
    runSettlement: (...args: unknown[]) => runSettlementMock(...args),
    summarizeSettlementRun: () => ({ dryRun: false, settlement: null }),
    runEpochKeeperRuntime: jest.fn(),
  };
});

import { createPvt9OperationsRouter, METER_DEDUPE_PREPARE_PATH, SETTLEMENT_RUN_PATH } from './pvt9-operations';
import { ARMING_TOKEN } from '../core/pvt/settlement/operator-runtime';

const ADMIN_KEY = 'test-admin-key';

function buildApp(schedulerAuthed: boolean) {
  const app = express();
  app.use(express.json());
  const router = createPvt9OperationsRouter({
    db: {} as never,
    authenticateScheduler: async () => schedulerAuthed,
  });
  app.use(router);
  return app;
}

describe(`POST ${SETTLEMENT_RUN_PATH} — scheduler identity only`, () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    runSettlementMock.mockReset();
    runSettlementMock.mockResolvedValue({ dryRun: false, settlement: null });
    process.env.ADMIN_API_KEY = ADMIN_KEY;
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  it('the scheduler identity fires a REAL settlement (dryRun:false) with no body token', async () => {
    const res = await request(buildApp(true)).post(SETTLEMENT_RUN_PATH).send({});
    expect(res.status).toBe(200);
    expect(runSettlementMock).toHaveBeenCalledTimes(1);
    expect(runSettlementMock.mock.calls[0][0]).toMatchObject({ dryRun: false });
  });

  it('RED: the static admin key with the old confirmation token is refused 403; settlement never runs', async () => {
    for (const header of ['x-admin-key', 'x-admin-secret']) {
      const res = await request(buildApp(false))
        .post(SETTLEMENT_RUN_PATH).set(header, ADMIN_KEY).send({ confirm: ARMING_TOKEN });
      expect(res.status).toBe(403);
    }
    const dry = await request(buildApp(false)).post(SETTLEMENT_RUN_PATH).set('x-admin-key', ADMIN_KEY).send({ dryRun: true });
    expect(dry.status).toBe(403);
    expect(runSettlementMock).not.toHaveBeenCalled();
  });

  it('RED: no identity at all is refused 403', async () => {
    const res = await request(buildApp(false)).post(SETTLEMENT_RUN_PATH).send({ confirm: ARMING_TOKEN });
    expect(res.status).toBe(403);
    expect(runSettlementMock).not.toHaveBeenCalled();
  });
});

describe(`POST ${SETTLEMENT_RUN_PATH} — a scheduler-identity dry run`, () => {
  beforeEach(() => {
    runSettlementMock.mockReset();
    runSettlementMock.mockResolvedValue({ dryRun: true, settlement: null });
  });

  it('the scheduler identity may ask for a dry run, so no static key is needed to preview', async () => {
    const res = await request(buildApp(true)).post(SETTLEMENT_RUN_PATH).send({ dryRun: true });
    expect(res.status).toBe(200);
    expect(runSettlementMock).toHaveBeenCalledTimes(1);
    expect(runSettlementMock.mock.calls[0][0]).toMatchObject({ dryRun: true });
  });

  it('RED: a dryRun that is not a boolean is refused, never turned into a real run', async () => {
    const res = await request(buildApp(true)).post(SETTLEMENT_RUN_PATH).send({ dryRun: 'true' });
    expect(res.status).toBe(400);
    expect(runSettlementMock).not.toHaveBeenCalled();
  });
});

describe(`POST ${METER_DEDUPE_PREPARE_PATH} — scheduler identity only`, () => {
  const OLD = { ...process.env };
  afterEach(() => { process.env = { ...OLD }; });

  it('RED: the static admin key no longer opens it', async () => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
    const res = await request(buildApp(false)).post(METER_DEDUPE_PREPARE_PATH).set('x-admin-key', ADMIN_KEY).send({ phase: 'capture' });
    expect(res.status).toBe(403);
  });

  it('negative control: the scheduler identity reaches the route (a missing phase is its own 400)', async () => {
    const res = await request(buildApp(true)).post(METER_DEDUPE_PREPARE_PATH).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('occurrence_carry_phase_required');
  });
});
