import type { AgentBankDeps, EscrowDocument } from '../agent-bank/types';
import { privateOrderReady, readPrivateOrderPage } from '../provenance/private-order-query';
import { getMyHumanJobs } from './human-jobs';
import { getJobDispute, type JobDisputeView } from './job-disputes';
import { COMMONS_COLLECTIONS, type HumanJob } from './types';

const JOB_ATTENTION_PAGE = 50;

export async function readHumanJobAttentionViews(deps: AgentBankDeps, wallet: string) {
  const collection = COMMONS_COLLECTIONS.HUMAN_JOBS;
  const canReadByOwner = await privateOrderReady(deps.db, collection);
  const scope = canReadByOwner
    ? await Promise.all(['poster_activity', 'assigned_activity'].map(view => readPrivateOrderPage<HumanJob>(
        deps.db, collection, view, [wallet], { limit: JOB_ATTENTION_PAGE },
      ))).then(([posted, assigned]) => ({ posted, assigned }))
    : await getMyHumanJobs(deps, wallet, { limit: JOB_ATTENTION_PAGE });

  type Funding = Pick<EscrowDocument, 'status' | 'auto_release_at'>;
  type Dispute = Pick<JobDisputeView, 'refund_claimable' | 'resolution'>;
  const escrows: Record<string, Funding> = {};
  const disputes: Record<string, Dispute> = {};
  let incomplete = false;
  const fundedStatusJobs = [...scope.posted.filter(job => job.accepted_applicant_wallet_id), ...scope.assigned]
    .filter(job => job.status === 'in_progress' && job.escrow_id && !job.completion_pe_id);
  const refunds = scope.posted.filter(job => job.status === 'disputed');
  await Promise.all([
    (async () => {
      if (fundedStatusJobs.length === 0) return;
      try {
        const refs = [...new Set(fundedStatusJobs.map(row => row.escrow_id!))]
          .map(id => deps.db.collection('escrows').doc(id));
        const rows = await deps.db.getAll(...refs);
        const found = new Map(rows.filter(row => row.exists).map(row => [row.id, row.data() as EscrowDocument]));
        for (const job of fundedStatusJobs) {
          const row = found.get(job.escrow_id!);
          if (!row) { incomplete = true; continue; }
          escrows[job.job_id] = { status: row.status, auto_release_at: row.auto_release_at };
        }
      } catch {
        incomplete = true;
      }
    })(),
    Promise.all(refunds.map(async job => {
      try {
        const row = await getJobDispute(deps, wallet, job.job_id);
        disputes[job.job_id] = { refund_claimable: row.refund_claimable, resolution: row.resolution };
      } catch {
        incomplete = true;
      }
    })),
  ]);
  return { ...scope, attention: { escrows, disputes, incomplete } };
}
