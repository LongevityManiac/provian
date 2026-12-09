import { randomUUID } from 'node:crypto';
import { Firestore } from 'firebase-admin/firestore';
import { PRIVATE_RETENTION_STATE_COLLECTION, PRIVATE_RETENTION_STATE_DOC } from '../provenance/private-retention';
import { privateFirestore } from '../provenance/private-store';
import { emptyCourtSummary, emptyPromiseSummary, readPublicRecordHistory, refreshPublicRecordHistory } from './history-snapshot';

const suite = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') ? describe : describe.skip;

suite('public record history snapshots', () => {
  it('counts the existing public signals from encrypted history, excludes hidden vouchers, and retires removed counts', async () => {
    const previousKey = process.env.RELAY_SIGNING_KEY;
    process.env.RELAY_SIGNING_KEY = 'local-history-snapshot-synthetic-key';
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

      await db.collection('commons_burn_vouches').doc('v1').delete();
      await refreshPublicRecordHistory(db, now + 5 * 60_000);
      expect((await readPublicRecordHistory(db, 'wallet_agent', 'agent'))?.vouches).toBe(0);
    } finally {
      await raw.terminate();
      if (previousKey === undefined) delete process.env.RELAY_SIGNING_KEY;
      else process.env.RELAY_SIGNING_KEY = previousKey;
    }
  });
});
