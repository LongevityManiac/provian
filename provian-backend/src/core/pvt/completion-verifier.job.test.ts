/**
 * The `human_job_delivered` verifier: a poster's confirmation lifts exactly the delivery it approved.
 *
 * The confirmation pins the delivery PE it approved (`confirmed_completion_pe_id`) beside itself, and a
 * delivery after a confirmation is refused, so the confirmation, the delivery shown on the job and
 * the delivery PE it lifts are always the same one. The verifier holds that line itself: a delivery
 * PE other than the approved one is refused by name, even when the job document were to name it.
 * The distinct-owner fence and the mint-once claim are tested on their own; here they are mocked to
 * a distinct owner and a fresh slot so the suite exercises the binding.
 */
import { describe, it, expect, jest } from '@jest/globals';

jest.mock('./policy/same-owner-detection', () => {
  const actual = jest.requireActual('./policy/same-owner-detection') as typeof import('./policy/same-owner-detection');
  return {
    ...actual,
    detectSameOwnerTransfer: jest.fn(async () => ({ selfReferencing: false, sharedBeneficialOwnership: false, unresolvable: false, reason: 'distinct_owner:test' })),
  };
});
jest.mock('./completion-claim', () => {
  const actual = jest.requireActual('./completion-claim') as typeof import('./completion-claim');
  return { ...actual, prepareCompletionMintClaim: jest.fn(async () => ({ evidence: { relation: 'owner', claim: { owner_pe_id: 'pe_delivery_1' } } })) };
});

// eslint-disable-next-line import/first
import { verifySubstantiveOutcomeCompletion } from './completion-verifier';

const T0 = 1_800_000_000_000;
const POSTER_ADDR = '0x' + '2'.repeat(40);

function envelope(id: string, actionType: string, wallet: string, ts: number): Record<string, unknown> {
  return { id, action_type: actionType, user_id: wallet, wallet_id: wallet, timestamp: ts, counterparty_address: actionType === 'human_job_delivered' ? POSTER_ADDR : null, metadata: { job_id: 'hjob_1' } };
}

function mockDb(job: Record<string, unknown>) {
  const envelopes: Record<string, Record<string, unknown>> = {
    pe_delivery_1: envelope('pe_delivery_1', 'human_job_delivered', 'worker', T0),
    pe_delivery_2: envelope('pe_delivery_2', 'human_job_delivered', 'worker', T0 + 10),
    pe_confirm: envelope('pe_confirm', 'human_job_completed', 'poster', T0 + 20),
  };
  const collections: Record<string, Record<string, Record<string, unknown>>> = {
    provenance_envelopes: envelopes,
    commons_human_jobs: { hjob_1: job },
  };
  return {
    collection: (name: string) => ({
      doc: (id: string) => ({ get: async () => ({ exists: collections[name]?.[id] !== undefined, data: () => collections[name]?.[id] }) }),
    }),
  } as unknown as import('firebase-admin').firestore.Firestore;
}

const job = (over: Record<string, unknown>): Record<string, unknown> => ({
  job_id: 'hjob_1', poster_wallet_id: 'poster', poster_address: POSTER_ADDR, accepted_applicant_wallet_id: 'worker',
  status: 'in_progress', poster_confirmed_at: T0 + 20, confirmation_pe_id: 'pe_confirm', ...over,
});
const row = (peId: string, ts: number) => ({ peId, userId: 'worker', actionType: 'human_job_delivered', timestamp: ts });

describe('human_job_delivered: the confirmation lifts the delivery it approved', () => {
  it('promotes the approved delivery', async () => {
    const db = mockDb(job({ completion_pe_id: 'pe_delivery_1', confirmed_completion_pe_id: 'pe_delivery_1' }));
    const v = await verifySubstantiveOutcomeCompletion(db, row('pe_delivery_1', T0), { nowMs: T0 + 100 });
    expect(v.kind).toBe('promote');
  });

  it('RED: refuses a delivery PE the confirmation did not approve, even when the job names it as its delivery', async () => {
    const db = mockDb(job({ completion_pe_id: 'pe_delivery_2', confirmed_completion_pe_id: 'pe_delivery_1' }));
    const v = await verifySubstantiveOutcomeCompletion(db, row('pe_delivery_2', T0 + 10), { nowMs: T0 + 100 });
    expect(v).toEqual({ kind: 'refused', outcome: 'refused_completion_binding', reason: 'confirmation_approved_another_delivery' });
  });

  it('a confirmation made before the approved delivery was pinned is still judged by the job and the timestamps', async () => {
    const db = mockDb(job({ completion_pe_id: 'pe_delivery_1' }));
    expect((await verifySubstantiveOutcomeCompletion(db, row('pe_delivery_1', T0), { nowMs: T0 + 100 })).kind).toBe('promote');
  });
});
