import { createHash, randomUUID } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { isExcludedFromPublicDisplay } from './core/commons/public-visibility';
import {
  WALLET_PE_COUNT_FIELD,
  WALLET_WEEKLY_PE_COUNT_FIELD,
  WALLET_WEEKLY_WEEK_START_FIELD,
  currentWeekWalletCount,
} from './core/pvt/wallet-ranking-fields';
import { getWeekStart } from './core/pvt/week-start';
import { visitQueryDocuments } from './core/provenance/private-store';
import { type LeaderboardWindow, type NetworkStatsProjection, readNetworkStats } from './network-stats-projection';

const COLLECTION = 'public_network_stats_v1';
const WINDOWS = ['all', 'week'] as const;
const RANK_WINDOWS = [...WINDOWS, 'agent_activity'] as const;
type RankWindow = typeof RANK_WINDOWS[number];
const COUNTS_PER_BLOCK = 192;
const PREVIOUS_GENERATION_GRACE_MS = 20 * 60_000;
type Stats = NetworkStatsProjection['statsData'];

interface RankBand {
  count: number;
  above_or_equal: number;
}

export interface NetworkSnapshot {
  generation: string;
  weekStart: number;
  stats: Stats;
}

function rankBands(histogram: Map<number, number>): RankBand[] {
  let aboveOrEqual = 0;
  return [...histogram].sort(([left], [right]) => right - left).map(([count, wallets]) => {
    aboveOrEqual += wallets;
    return { count, above_or_equal: aboveOrEqual };
  }).reverse();
}

function blocks(db: Firestore, generation: string, window: RankWindow) {
  const record = db.collection(COLLECTION).doc(generation);
  if (window === 'all') return record.collection('all_ranks');
  if (window === 'week') return record.collection('week_ranks');
  return record.collection('agent_activity_ranks');
}

async function addPublishedNames(db: Firestore, projection: NetworkStatsProjection): Promise<void> {
  await Promise.all(WINDOW_NAME_JOINS.map(async ({ owner, collection, idOf, isPublished }) => {
    const rows = projection.statsData.leaderboard
      .map((entry, index) => ({ entry, id: idOf(projection)[index] }))
      .filter(row => row.entry.ownerType === owner && typeof row.id === 'string' && row.id.length > 0);
    if (rows.length === 0) return;
    try {
      const documents = await db.getAll(...rows.map(({ id }) => db.collection(collection).doc(id)));
      const names = new Map<string, string>();
      for (const doc of documents) {
        const data = doc.data();
        const name = data?.display_name;
        if (isPublished(data) && typeof name === 'string' && name.length > 0) names.set(doc.id, name);
      }
      for (const { entry, id } of rows) {
        const name = names.get(id);
        if (name !== undefined) entry.displayName = name;
      }
    } catch (error) {
      console.warn('[network-stats] leaderboard display names unavailable:', error);
    }
  }));
}

const WINDOW_NAME_JOINS = [
  {
    owner: 'agent', collection: 'agent_wallets', idOf: (projection: NetworkStatsProjection) => projection.leaderboardWalletIds,
    isPublished: (data: FirebaseFirestore.DocumentData | undefined) => !!data,
  },
  {
    owner: 'human', collection: 'commons_profiles', idOf: (projection: NetworkStatsProjection) => projection.leaderboardOwnerIds,
    isPublished: (data: FirebaseFirestore.DocumentData | undefined) => data?.status === 'active',
  },
] as const;

/** Anonymous and signed-in requests only read a published generation. Aggregate once in maintenance. */
export async function refreshNetworkStatsSnapshot(
  db: Firestore,
  counters: { totalPEs: number; pesLast24h: number },
  now: number = Date.now(),
): Promise<void> {
  const projections = await Promise.all(WINDOWS.map(window => readNetworkStats(db, { window, now, counters })));
  const [all, week] = projections;
  const weekStart = getWeekStart(now);
  const histograms = { all: new Map<number, number>(), week: new Map<number, number>() };
  const activity = new Map<number, number>();
  let activeAgents = 0;
  await Promise.all([visitQueryDocuments(db.collection('wallets').select(WALLET_PE_COUNT_FIELD, WALLET_WEEKLY_PE_COUNT_FIELD,
    WALLET_WEEKLY_WEEK_START_FIELD), doc => {
    if (!all.testIdSet.has(doc.id)) {
      const count: unknown = doc.get(WALLET_PE_COUNT_FIELD);
      if (typeof count === 'number' && Number.isFinite(count)) histograms.all.set(count, (histograms.all.get(count) ?? 0) + 1);
    }
    if (!week.testIdSet.has(doc.id) && doc.get(WALLET_WEEKLY_WEEK_START_FIELD) === weekStart) {
      const count: unknown = doc.get(WALLET_WEEKLY_PE_COUNT_FIELD);
      if (typeof count === 'number' && Number.isFinite(count)) histograms.week.set(count, (histograms.week.get(count) ?? 0) + 1);
    }
  }), visitQueryDocuments(db.collection('agent_wallets').where('status', '==', 'active').select('economic_activity_usd'), doc => {
    activeAgents++;
    const score: unknown = doc.get('economic_activity_usd');
    if (typeof score === 'number' && Number.isFinite(score)) activity.set(score, (activity.get(score) ?? 0) + 1);
  })]);
  await Promise.all(projections.map(projection => addPublishedNames(db, projection)));
  for (const projection of projections) projection.statsData.pesLast24h = counters.pesLast24h;
  const bands = { all: rankBands(histograms.all), week: rankBands(histograms.week), agent_activity: rankBands(activity) };
  const fingerprint = createHash('sha256').update(JSON.stringify([weekStart, activeAgents, bands])).digest('hex');
  const collection = db.collection(COLLECTION);
  const head = collection.doc('current');
  const stored = (await head.get()).data();
  const stats = { all: all.statsData, week: week.statsData };
  if (stored?.fingerprint === fingerprint) {
    await db.runTransaction(async tx => {
      const existing = (await tx.get(head)).data();
      if (existing?.fingerprint === fingerprint && existing.observed_at <= now) tx.update(head, { stats, observed_at: now });
    });
  } else {
    const generation = randomUUID();
    const record = collection.doc(generation);
    const retireAt = now + PREVIOUS_GENERATION_GRACE_MS;
    await record.set({ retire_at: retireAt });
    let batch = db.batch();
    let pending = 0;
    for (const window of RANK_WINDOWS) {
      for (let offset = 0; offset < bands[window].length; offset += COUNTS_PER_BLOCK) {
        const values = bands[window].slice(offset, offset + COUNTS_PER_BLOCK);
        const maxCount = values[values.length - 1].count;
        batch.set(blocks(db, generation, window).doc(String(offset)), { max_count: maxCount, values });
        if (++pending === 100) {
          await batch.commit();
          batch = db.batch();
          pending = 0;
        }
      }
    }
    if (pending > 0) await batch.commit();
    await db.runTransaction(async tx => {
      const current = (await tx.get(head)).data();
      if (current?.observed_at > now || Date.now() >= retireAt) return;
      tx.set(head, { generation, fingerprint, weekStart, stats, activeAgents, observed_at: now });
      tx.update(record, { retire_at: null });
      if (typeof current?.generation === 'string') tx.set(collection.doc(current.generation), { retire_at: retireAt });
    });
  }

  const retired = await collection.where('retire_at', '>', 0).where('retire_at', '<', Date.now()).limit(1).get();
  const generation = retired.docs[0];
  if (!generation) return;
  const pages = await Promise.all(RANK_WINDOWS.map(window => blocks(db, generation.id, window).limit(150).get()));
  const cleanup = db.batch();
  for (const page of pages) for (const doc of page.docs) cleanup.delete(doc.ref);
  if (pages.every(page => page.size < 150)) cleanup.delete(generation.ref);
  await cleanup.commit();
}

export async function readNetworkStatsSnapshot(db: Firestore, window: LeaderboardWindow): Promise<NetworkSnapshot | null> {
  const row = (await db.collection(COLLECTION).doc('current').get()).data();
  if (!row || typeof row.generation !== 'string' || typeof row.weekStart !== 'number' || !row.stats?.[window]) return null;
  return { generation: row.generation, weekStart: row.weekStart, stats: row.stats[window] };
}

export async function readPublishedWalletRank(
  db: Firestore, snapshot: NetworkSnapshot, window: LeaderboardWindow, wallet: FirebaseFirestore.DocumentData,
): Promise<number | null> {
  if (isExcludedFromPublicDisplay(wallet)) return null;
  const count = window === 'week' ? currentWeekWalletCount(wallet, snapshot.weekStart) : wallet[WALLET_PE_COUNT_FIELD];
  const own = typeof count === 'number' && Number.isFinite(count) ? count : 0;
  if (window === 'week' && own <= 0) return null;
  return readRank(db, snapshot.generation, window, own);
}

export async function readPublishedAgentActivityRank(
  db: Firestore, score: number,
): Promise<{ rank: number; activeAgents: number } | null> {
  const row = (await db.collection(COLLECTION).doc('current').get()).data();
  if (!row || typeof row.generation !== 'string' || !Number.isSafeInteger(row.activeAgents)) return null;
  return { rank: await readRank(db, row.generation, 'agent_activity', score), activeAgents: row.activeAgents };
}

async function readRank(db: Firestore, generation: string, window: RankWindow, own: number): Promise<number> {
  const page = await blocks(db, generation, window).where('max_count', '>', own).orderBy('max_count').limit(1).get();
  if (page.empty) return 1;
  const bands = page.docs[0].get('values') as RankBand[];
  const next = bands.find(band => band.count > own);
  if (!next || !Number.isSafeInteger(next.above_or_equal)) throw new Error('invalid network rank block');
  return next.above_or_equal + 1;
}
