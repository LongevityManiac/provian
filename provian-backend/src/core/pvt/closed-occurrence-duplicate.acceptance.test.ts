/**
 * An act whose occurrence was already counted, under a claim document that has since expired.
 *
 * The permanent fingerprint set outlives the claim document. A later witness of the same act must
 * seal as a zero-value duplicate for EVERY claim kind, through the real accrual and seal, and never
 * fail its caller. Each kind is first proven to earn, so the zero is the duplicate's and not a row
 * that could not mint anyway.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import type { FakeFirestore } from './__test-helpers__/fake-firestore';
import type { BeneficiaryCacheEntry } from './beneficiary';

let mockDb: FakeFirestore;
jest.mock('firebase-admin', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createFakeFirestore: mk } = require('./__test-helpers__/fake-firestore');
  const db = mk();
  mockDb = db;
  const firestore = Object.assign(() => db, {
    FieldValue: { increment: (n: number) => ({ __increment: n }) },
  });
  return { __esModule: true, default: { firestore }, firestore };
});
jest.mock('../../cache', () => ({
  cache: {
    getUserDailyPECountStrict: jest.fn(async () => 0),
    getUserActionTypeCountStrict: jest.fn(async () => 0),
    isArtifactHashSeen: async () => false,
    recordArtifactHash: async () => {},
    incrementUserActionTypeCount: jest.fn(async () => 1),
    incrementHourlyPECount: jest.fn(async () => {}),
    commitPEAccountingCountersOnce: jest.fn(async () => ({ idempotent: false })),
  },
  CacheUnavailableError: class CacheUnavailableError extends Error {},
}));
const mockResolveBeneficiary = jest.fn<(...a: unknown[]) => Promise<BeneficiaryCacheEntry>>(async () => ({
  linked: false, humanWalletId: null, humanUserId: null, humanAddress: null, agentShareBps: null,
}));
jest.mock('./beneficiary', () => ({ resolveBeneficiary: mockResolveBeneficiary }));
jest.mock('../jurisdiction/jurisdiction-policy', () => ({ getJurisdictionPolicy: async () => 'immediate' }));
jest.mock('./delegation-pe', () => ({ isDelegationQualifying: () => false, createDelegationPE: async () => {} }));
jest.mock('../provenance/pe-type-catalog', () => ({
  getCategoryForActionType: async (type: string) => (/send|x402|escrow/.test(type) ? 'financial' : 'compute'),
  recordActionTypeObservation: async () => {},
}));
jest.mock('../foundation-membership/client', () => ({
  loadFoundationMembershipConfig: () => ({ enabled: false }),
  queueInitialMembershipGrants: async () => {},
}));

import { createHash } from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { recordPEAccrual, type RecordPEAccrualParams } from '../../pvt-accrual';
import { BatchOccurrences, crossWitnessOccurrenceDigest } from '../meter/batch-occurrences';
import { mintOnceClaimCollectionFor, type MintOnceClaimEvidence, type MintOnceClaimKind } from './mint-once-claim';

const T0 = Date.UTC(2026, 8, 4, 12, 0);
const LATER = T0 + 40 * 86_400_000;
const AGENT = 'agent_closed';
const ADDR = `0x${'a1'.repeat(20)}`;
const CP = `0x${'c2'.repeat(20)}`;
const TX = `0x${'f4'.repeat(32)}`;
const COMMIT = 'c'.repeat(40);
const OCCURRENCE = createHash('sha256').update('compute_session:trace-1').digest('hex');

const KINDS: Record<Exclude<MintOnceClaimKind, 'artifact'>, Record<string, unknown>> = {
  commit: { actionType: 'service:github_commit', commitSha: COMMIT, economicCanonicalEventId: `github:commit:${COMMIT}`,
    economicSessionLineageId: `session:github-app:${COMMIT}`, attestationDepth: 'on_chain_verified' },
  x402: { actionType: 'x402_payment', x402PayerAddress: ADDR, x402SettlementTxHash: TX, x402ChainVerified: true,
    economicCanonicalEventId: `8453:${TX}:0`, walletAddress: ADDR, counterpartyAddress: CP, ownerType: 'agent' },
  financial_settlement: { actionType: 'send', economicCanonicalEventId: `8453:${TX}:3`, walletAddress: ADDR,
    counterpartyAddress: CP, ownerType: 'agent' },
  occurrence: { actionType: 'compute_session', sovereignWorkOccurrenceId: 'occurrence-0001', sovereignWorkSignerAddress: ADDR,
    economicCanonicalEventId: `sovereign_work:${ADDR}:occurrence-0001` },
  device_occurrence: { actionType: 'compute_session', deviceWitnessedOccurrenceHash: OCCURRENCE,
    economicCanonicalEventId: 'compute_session:trace-1' },
  completion: { actionType: 'escrow_completed', completionCanonicalId: 'escrow:esc_closed-1',
    economicCanonicalEventId: `8453:${TX}:7`, counterpartyAddress: CP, walletAddress: ADDR, ownerType: 'agent' },
};
interface Row {
  mint_status: string; mint_disposition: string; disposition_reason_code: string;
  estimatedPVT: number; record_points_atomic: string;
  mint_once_claim_evidence: MintOnceClaimEvidence[]; mint_once_claim_evidence_hash: string | null;
}
async function seal(kind: keyof typeof KINDS, peId: string, timestamp: number): Promise<Row> {
  await recordPEAccrual({
    peId, userId: AGENT, integrationSource: 'agent_bank_generate_pe', attestationDepth: 'software', peHash: `h_${peId}`,
    timestamp, deviceAttestationId: `dev_${peId}`, economicEvidenceState: 'verified', throwOnError: true, ...KINDS[kind],
  } as unknown as RecordPEAccrualParams);
  const row = mockDb.store.get(`pe_history/${peId}`);
  if (!row) throw new Error(`no row for ${peId}`);
  return row as unknown as Row;
}
/** The claim document expires; its fingerprint, committed when the act was counted, stays. */
async function expireClaim(kind: keyof typeof KINDS, evidence: readonly MintOnceClaimEvidence[]): Promise<void> {
  const db = mockDb as unknown as Firestore;
  const owned = evidence.find((item) => item.claim.claim_kind === kind);
  if (owned?.relation !== 'owner') throw new Error(`the first witness owns no ${kind} claim`);
  const collection = mintOnceClaimCollectionFor(kind);
  const occurrences = new BatchOccurrences(db);
  expect(await occurrences.remember(owned.claim.subject_id,
    kind === 'device_occurrence' ? owned.claim.event_id : crossWitnessOccurrenceDigest(collection, owned.claim.claim_id))).toBe(true);
  await db.runTransaction(async (txn) => { await occurrences.inspect(txn); occurrences.commit(txn); });
  expect(mockDb.store.delete(`${collection}/${owned.claim.claim_id}`)).toBe(true);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDb.store.clear();
  mockDb.ops.length = 0;
  mockDb.store.set('agent_wallets/wallet_aw_closed', {
    id: 'wallet_aw_closed', agent_id: AGENT, address: ADDR, status: 'active', platform: 'live',
  });
  mockDb.store.set('meter_occurrence_carry_v1/live', { complete: true });
});

describe.each(Object.keys(KINDS) as (keyof typeof KINDS)[])('a %s act counted under an expired claim', (kind) => {
  it('seals a zero-value duplicate and leaves the slot closed', async () => {
    const first = await seal(kind, 'pe_first', T0);
    expect(first.mint_status).toBe('eligible');
    expect(BigInt(first.record_points_atomic)).toBeGreaterThan(0n);
    await expireClaim(kind, first.mint_once_claim_evidence);

    const second = await seal(kind, 'pe_second', LATER);
    expect(second).toMatchObject({
      mint_status: 'corroborated_duplicate', mint_disposition: 'ineligible_terminal', disposition_reason_code: 'exact_duplicate',
      estimatedPVT: 0, record_points_atomic: '0',
    });
    // Nothing is left to name the owner, and the duplicate must not take the slot for itself.
    expect(second.mint_once_claim_evidence.filter((item) => item.claim.claim_kind === kind)).toEqual([]);
    expect([...mockDb.store.keys()].filter((key) => key.startsWith(`${mintOnceClaimCollectionFor(kind)}/`))).toEqual([]);
  });

  it('control: with the claim still standing, the same second witness names its owner', async () => {
    await seal(kind, 'pe_first', T0);
    const second = await seal(kind, 'pe_second', T0 + 60_000);
    expect(second.mint_status).toBe('corroborated_duplicate');
    expect(second.mint_once_claim_evidence.find((item) => item.claim.claim_kind === kind))
      .toMatchObject({ relation: 'duplicate', claim: { owner_pe_id: 'pe_first' } });
  });
});
