import { randomUUID } from 'node:crypto';
import { Firestore } from 'firebase-admin/firestore';
import express from 'express';
import request from 'supertest';
import type { RedisCache } from '../../cache';
import { createAgentProfileRouter } from '../../routes/agent-profile';
import { createAgentRecordRouter } from '../../routes/agent-record';
import { PRIVATE_RETENTION_STATE_COLLECTION, PRIVATE_RETENTION_STATE_DOC } from '../provenance/private-retention';
import { privateFirestore } from '../provenance/private-store';
import { emptyCourtSummary, emptyPromiseSummary, invalidatePublicRecordHistory, readPublicRecordHistory, refreshPublicRecordHistory } from './history-snapshot';

const suite = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') ? describe : describe.skip;

function pauseNextPublicHistoryPublish(db: Firestore) {
  let announce = () => {};
  let release = () => {};
  const staged = new Promise<void>(resolve => { announce = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const makeWriter = db.bulkWriter.bind(db);
  const pauseWriter = jest.spyOn(db, 'bulkWriter').mockImplementationOnce(() => {
    const writer = makeWriter();
    const close = writer.close.bind(writer);
    writer.close = async () => {
      await close();
      announce();
      await resume;
    };
    return writer;
  });
  return { staged, release, restore: () => pauseWriter.mockRestore() };
}

suite('public record history snapshots', () => {
  it('counts the existing public signals from encrypted history, excludes hidden vouchers, and retires removed counts', async () => {
    const previousKey = process.env.RELAY_SIGNING_KEY;
    const previousLaunch = process.env.PUBLIC_LAUNCH;
    process.env.RELAY_SIGNING_KEY = 'local-history-snapshot-synthetic-key';
    process.env.PUBLIC_LAUNCH = 'true';
    const raw = new Firestore({ projectId: 'demo-cost-cut', databaseId: `record-history-${randomUUID().slice(0, 8)}` });
    const db = privateFirestore(raw);
    try {
      await raw.collection(PRIVATE_RETENTION_STATE_COLLECTION).doc(PRIVATE_RETENTION_STATE_DOC)
        .set({ opaque_records_complete: true, opaque_ids_ready: true });
      expect(await readPublicRecordHistory(db, 'wallet_agent', 'agent')).toBeNull();
      const rows = [
        ['wallets', 'hidden', { platform: 'test' }],
        ['commons_burn_vouches', 'v1', { voucher_wallet_id: 'open', target_agent_id: 'agent' }],
        ['commons_burn_vouches', 'v2', { voucher_wallet_id: 'hidden', target_agent_id: 'agent' }],
        ['bond_claims', 'b1', { respondent_wallet_id: 'wallet_agent', status: 'filed' }],
        ['bond_claims', 'b2', { respondent_wallet_id: 'wallet_agent', status: 'upheld' }],
        ['general_disputes', 'd1', { filed_by: 'wallet_agent', respondent: 'wallet_agent', resolution: 'partial' }],
        ['arbitrators', 'wallet_agent', { total_cases: 2 }],
        ['promises', 'p1', { borrower_wallet_id: 'wallet_agent', status: 'settled' }],
        ['promises', 'p2', { borrower_wallet_id: 'wallet_agent', status: 'defaulted' }],
        ['promises', 'p3', { borrower_wallet_id: 'wallet_agent', status: 'open' }],
      ] as const;
      for (const [collection, key, data] of rows) await db.collection(collection).doc(key).set(data);
      const now = Date.now();
      await refreshPublicRecordHistory(db, now);
      expect(await readPublicRecordHistory(db, 'wallet_agent', 'agent')).toEqual({
        history: {
          court: {
            bond_claims_against: { total: 2, upheld: 1, dismissed: 0, open: 1 },
            general_disputes: { filed_by_agent: 1, against_agent: 1, resolved_against_agent: 1 },
            arbitration_cases: 2,
          },
          promises: { issued: 3, settled: 1, defaulted: 1, fulfillment_rate: 0.5 },
        },
        vouches: 1,
      });
      expect(await readPublicRecordHistory(db, 'unknown-wallet', 'unknown-agent')).toEqual({
        history: { court: emptyCourtSummary(), promises: emptyPromiseSummary() }, vouches: 0,
      });

      const head = raw.collection('public_record_history_v1').doc('current');
      const beforeModeration = (await head.get()).data();
      const moderation = db.batch();
      moderation.set(db.collection('wallets').doc('open'), { public_visibility: 'hidden_moderation' }, { merge: true });
      invalidatePublicRecordHistory(db, moderation);

      const cacheGet = jest.fn(async () => {
        await moderation.commit();
        return { found: true, vouch_count: 1 };
      });
      const cache = { get: cacheGet, checkRateLimit: async () => ({ allowed: true }) } as unknown as RedisCache;
      const app = express();
      app.use('/agents', createAgentRecordRouter({ db, cache }), createAgentProfileRouter({ db, cache }));
      await request(app).get('/agents/agent/record').expect(503);
      expect(cacheGet).toHaveBeenCalledTimes(1);
      cacheGet.mockClear();

      // A scheduler invocation from the old release can still overwrite the head.
      await head.set({ generation: beforeModeration?.generation, fingerprint: beforeModeration?.fingerprint, observed_at: now });
      expect(await readPublicRecordHistory(db, 'wallet_agent', 'agent')).toBeNull();
      await request(app).get('/agents/agent/record').expect(503);
      await request(app).get('/agents/agent/profile').expect(503);
      await request(app).get('/agents/agent/badge.svg').expect(503);
      expect(cacheGet).not.toHaveBeenCalled();

      await refreshPublicRecordHistory(db, now + 5 * 60_000);
      expect((await readPublicRecordHistory(db, 'wallet_agent', 'agent'))?.vouches).toBe(0);
    } finally {
      await raw.terminate();
      if (previousKey === undefined) delete process.env.RELAY_SIGNING_KEY;
      else process.env.RELAY_SIGNING_KEY = previousKey;
      if (previousLaunch === undefined) delete process.env.PUBLIC_LAUNCH;
      else process.env.PUBLIC_LAUNCH = previousLaunch;
    }
  });

  it('keeps newer unchanged public counts when an older changed build finishes last', async () => {
    const db = new Firestore({ projectId: 'demo-cost-cut', databaseId: `record-race-${randomUUID().slice(0, 8)}` });
    try {
      const now = Date.now();
      const claim = db.collection('bond_claims').doc('claim');
      await claim.set({ respondent_wallet_id: 'wallet_agent', status: 'filed' });
      await refreshPublicRecordHistory(db, now);

      await claim.update({ status: 'upheld' });
      const pause = pauseNextPublicHistoryPublish(db);
      const earlier = refreshPublicRecordHistory(db, now + 300_000);
      try {
        await Promise.race([pause.staged, earlier]);
        await claim.update({ status: 'filed' });
        await refreshPublicRecordHistory(db, now + 600_000);
      } finally {
        pause.release();
        await earlier;
        pause.restore();
      }

      const snapshot = await readPublicRecordHistory(db, 'wallet_agent', null);
      expect(snapshot?.history.court.bond_claims_against).toEqual({ total: 1, open: 1, upheld: 0, dismissed: 0 });
    } finally {
      await db.terminate();
    }
  });

  it('rejects a pre-moderation scan even when its relay clock is ahead of Firestore', async () => {
    const db = new Firestore({ projectId: 'demo-cost-cut', databaseId: `record-clock-${randomUUID().slice(0, 8)}` });
    try {
      const now = Date.now();
      await refreshPublicRecordHistory(db, now);
      await db.collection('commons_burn_vouches').doc('new-vouch').set({ voucher_wallet_id: 'voucher', target_agent_id: 'agent' });

      const pause = pauseNextPublicHistoryPublish(db);
      const ahead = refreshPublicRecordHistory(db, now + 300_000);
      try {
        await Promise.race([pause.staged, ahead]);
        const moderation = db.batch();
        moderation.set(db.collection('wallets').doc('voucher'), { public_visibility: 'hidden_moderation' });
        invalidatePublicRecordHistory(db, moderation);
        await moderation.commit();
      } finally {
        pause.release();
        await ahead;
        pause.restore();
      }

      expect((await db.collection('public_record_history_v1').doc('current').get()).get('observed_at')).toBe(now);
      await refreshPublicRecordHistory(db, now + 600_000);
      expect((await db.collection('public_record_history_v1').doc('current').get()).get('observed_at')).toBe(now + 600_000);
    } finally {
      await db.terminate();
    }
  });
});
