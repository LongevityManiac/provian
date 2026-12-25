import { randomUUID } from 'node:crypto';
import { Firestore } from 'firebase-admin/firestore';
import * as publicCounts from './core/agent-wallet/agent-pe-activity';
import { getWeekStart } from './core/pvt/week-start';
import { readNetworkStats, resolveWalletRank } from './network-stats-projection';
import { readNetworkStatsSnapshot, readPublishedAgentActivityRank, readPublishedWalletRank, refreshNetworkStatsSnapshot } from './network-stats-snapshot';

const suite = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') ? describe : describe.skip;

suite('network statistics published rank', () => {
  it('retains board and exact rank parity including hidden wallets, ties, and block boundaries', async () => {
    const db = new Firestore({ projectId: 'demo-cost-cut', databaseId: `stats-${randomUUID().slice(0, 8)}` });
    jest.spyOn(publicCounts, 'countVisibleAgentPEs').mockImplementation(async (_db, id) => (id === 'tie' ? 192 : Number(id.split('-')[1])));
    try {
      const now = Date.now();
      const week = getWeekStart(now);
      const wallets = db.collection('wallets');
      const agents = db.collection('agent_wallets');
      const batch = db.batch();
      for (let count = 1; count <= 220; count++) {
        const id = `owner-${count}`;
        batch.set(wallets.doc(id), { user_id: id, type: 'human', address: id, pe_count: count,
          weekly_pe_count: count, weekly_week_start: week });
        batch.set(agents.doc(`agent-${count}`), { status: 'active', economic_activity_usd: count });
      }
      for (const [id, count, hidden] of [['tie', 192, false], ['hidden', 500, true]] as const) {
        batch.set(wallets.doc(id), { type: 'human', address: id, pe_count: count,
          weekly_pe_count: count, weekly_week_start: week, platform: hidden ? 'test' : 'ios' });
      }
      batch.set(agents.doc('equal-score'), { status: 'active', economic_activity_usd: 192 });
      batch.set(agents.doc('no-score'), { status: 'active' });
      batch.set(agents.doc('inactive'), { status: 'revoked', economic_activity_usd: 600 });
      await batch.commit();
      const totals = { totalPEs: 25000, pesLast24h: 900 };
      await refreshNetworkStatsSnapshot(db, totals, now);
      for (const score of [0, 191, 192, 192.5, 193, 220, 500]) {
        const higher = await agents.where('status', '==', 'active').where('economic_activity_usd', '>', score).count().get();
        expect(await readPublishedAgentActivityRank(db, score)).toEqual({ rank: 1 + higher.data().count, activeAgents: 222 });
      }
      for (const window of ['all', 'week'] as const) {
        const old = await readNetworkStats(db, { window, now, counters: totals });
        const published = (await readNetworkStatsSnapshot(db, window))!;
        expect(published.stats).toEqual({ ...old.statsData, pesLast24h: 900 });
        for (const count of [1, 191, 192, 192.5, 193, 219, 220, 500]) {
          const wallet = { pe_count: count, weekly_pe_count: count, weekly_week_start: week };
          expect(await readPublishedWalletRank(db, published, window, wallet))
            .toBe(await resolveWalletRank(db, old.rankContext, { data: wallet }));
        }
        expect(await readPublishedWalletRank(db, published, window, { platform: 'test', pe_count: 500 })).toBeNull();
      }
      const original = (await readNetworkStatsSnapshot(db, 'all'))!;
      await refreshNetworkStatsSnapshot(db, { ...totals, pesLast24h: 901 });
      const refreshed = (await readNetworkStatsSnapshot(db, 'all'))!;
      expect(refreshed.generation).toBe(original.generation);
      expect(refreshed.stats.pesLast24h).toBe(901);
    } finally {
      jest.restoreAllMocks();
      await db.terminate();
    }
  });
});
