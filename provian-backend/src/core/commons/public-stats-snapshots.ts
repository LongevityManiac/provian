import type { Firestore } from 'firebase-admin/firestore';
import { getLeaderboard } from '../agent-wallet/leaderboard';
import { checkAllMilestones } from '../pvt/milestones';
import { getCourtStats, getGovernanceStats, getInstitutionsStats, getNetworkStats } from './feed';
import { getChannels } from './forum';
import { refreshHiddenAccountMembership } from './hidden-accounts';
import { getHumanJobStats, getJobCategories, getMarketBoardStats } from './human-jobs';
import { isPrivateFirestore } from '../provenance/private-store';
import type { CommonsDeps } from './types';

const COLLECTION = 'public_stats_snapshots_v1';
const INTERVAL_MS = 5 * 60_000;

const builders = {
  commons: getNetworkStats,
  institutions: getInstitutionsStats,
  court: getCourtStats,
  governance: getGovernanceStats,
  jobs: getHumanJobStats,
  market: getMarketBoardStats,
  job_categories: async (deps: CommonsDeps) => ({ categories: await getJobCategories(deps) }),
  forum_channels: async (deps: CommonsDeps) => ({ channels: await getChannels(deps) }),
  registry_record_counts: async (deps: CommonsDeps) => (await import('./profiles')).buildRegistryRecordCounts(deps),
  agent_leaderboard: (deps: CommonsDeps) => getLeaderboard(deps.db, deps.cache),
  pvt_milestones: checkAllMilestones,
};

export type PublicStatsKey = keyof typeof builders;

/** Run only in scheduled maintenance. Snapshots hold only each route's existing public response. */
export async function refreshPublicStatsSnapshots(deps: CommonsDeps): Promise<void> {
  const collection = deps.db.collection(COLLECTION);
  const now = Date.now();
  const period = Math.floor(now / INTERVAL_MS);
  const marker = collection.doc('last_refresh');
  const admitted = await deps.db.runTransaction(async tx => {
    const previous = (await tx.get(marker)).get('period');
    if (typeof previous === 'number' && previous >= period) return false;
    tx.set(marker, { period });
    return true;
  });
  if (!admitted) return;

  const visibility = isPrivateFirestore(deps.db) ? refreshHiddenAccountMembership(deps.db).catch(error => {
    console.error('[Scheduler] public visibility membership could not be refreshed', error);
  }) : undefined;
  const snapshots = Object.entries(builders).map(async ([key, build]) => {
    try {
      const payload = JSON.stringify(await build(deps));
      const doc = collection.doc(key);
      await deps.db.runTransaction(async tx => {
        const last = (await tx.get(doc)).get('observed_at');
        if (typeof last === 'number' && last > now) return;
        tx.set(doc, { payload, observed_at: now });
      });
    } catch (error) {
      console.error(`[Scheduler] public snapshot ${key} could not be refreshed`, error);
    }
  });
  await Promise.all([visibility, ...snapshots]);
}

/** A point read even when the current public request has no Redis cache hit. */
export async function readPublicStatsSnapshot(db: Firestore, key: PublicStatsKey): Promise<unknown | null> {
  const payload: unknown = (await db.collection(COLLECTION).doc(key).get()).get('payload');
  return typeof payload === 'string' ? JSON.parse(payload) : null;
}
