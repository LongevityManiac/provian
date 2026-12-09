/**
 * The dashboard read on the PE METER: stored totals from the aggregate + a live tail folded from
 * the identity's act keys — and nothing from `pe_history`.
 *
 * PARITY is the contract: the read equals the PURE reference fold over the same rows, field by
 * field, whether a row sits in the frozen sums (its act key long expired) or in the live tail.
 *
 * RED controls (each permanent and in-suite):
 * - a planted legacy `pe_history` row is NEVER read (the read is unchanged with it present);
 * - an UNMARKED act key (in no total) is never projected, while the same key marked is;
 * - a stored aggregate total that is wrong makes the read ≠ the fold (parity is not vacuous);
 * - single-lane acts kept on act pages are in the tail: removing the pages makes the read ≠ the
 *   fold, and an act on both an act key and a page counts once.
 */

import type { Firestore } from 'firebase-admin/firestore';
import type { PEHistoryDocument } from '../../../pe-history';
import { createFakeFirestore, type FakeFirestore } from '../__test-helpers__/fake-firestore';
import { seedActKeys, seedMeteredRows } from '../../meter/__test-helpers__/seed-act-keys';
import { fetchAgentPEActivity } from '../../agent-wallet/agent-pe-activity';
import { meterActIds } from '../__test-helpers__/meter-acts';
import { closeLiveTail } from './close-live-tails';
import { METER_ACT_KEYS_COLLECTION } from '../../meter/meter-store';
import { buildActPages, meterActPageId, METER_BATCH_ACTS_COLLECTION } from '../../meter/meter-act-pages';
import type { MeterActKeyDoc } from '../../meter/meter-act-key';
import { WEEK_MS } from '../week-start';
import {
  computeRecordSnapshot,
  disclosedRationalFactor,
  hashRecordEconomicSnapshot,
} from './monetary-accounting';
import { materializeProposedMonetaryPolicy } from './runtime-monetary-policy';
import {
  ECONOMIC_AGGREGATE_COLLECTION,
  ECONOMIC_AGGREGATE_SCHEMA_VERSION,
  emptyAggregateDocument,
  mutatePeHistoryRowWithAggregate,
} from './economic-aggregate';
import {
  emptyAggregateReadTrace,
  readAggregateMintStatusCounts,
  readEconomicAccrualProjection,
} from './economic-aggregate-read';
import {
  foldEconomicAccrualRows,
  type CurrentSettlementProjectionContext,
  type EconomicAccrualProjection,
} from './economic-projection';

const UNIT = 10n ** 18n;
const NOW = Date.UTC(2026, 9, 3, 12, 0, 0);
const DAY = WEEK_MS / 7;
const POLICY = materializeProposedMonetaryPolicy(0);

function db(fake: FakeFirestore): Firestore {
  return fake as unknown as Firestore;
}

interface RowSpec {
  peId: string;
  ageMs: number;
  userId?: string;
  beneficiary?: string | null;
  mintStatus?: PEHistoryDocument['mint_status'];
  category?: string;
  actionType?: string;
  /** A linked agent's share: the beneficiary receives the rest. */
  agentShareBps?: number;
}

function row(spec: RowSpec): PEHistoryDocument {
  const userId = spec.userId ?? 'user-1';
  const s = computeRecordSnapshot(POLICY, {
    peId: spec.peId,
    economicActorId: userId,
    actionType: spec.actionType ?? 'wallet_created',
    recordedAtMs: NOW - spec.ageMs,
    occurrenceOrdinal: 1,
    dailyOrdinal: 1,
    exactDuplicate: false,
    uniqueArtifact: false,
    attestationTier: 'software',
    linkageState: spec.agentShareBps !== undefined ? 'human_linked' : 'unlinked',
    ...(spec.agentShareBps !== undefined ? { beneficiaryAgentShareBps: spec.agentShareBps } : {}),
    evidenceState: 'verified',
    // A compute session is priced on its sealed lineage (the external-proof class a corroboration lifts).
    canonicalEventId: spec.actionType === 'compute_session' ? `compute_session:lineage-${spec.peId}` : null,
    selfReferencing: false,
    sharedBeneficialOwnership: false,
    pairChurnDetected: false,
    sessionLineageId: spec.actionType === 'compute_session' ? `lineage-${spec.peId}` : null,
    genesisReservation: null,
  });
  return {
    peId: spec.peId,
    userId,
    actionType: s.actionType,
    timestamp: s.recordedAtMs,
    category: spec.category ?? 'wallet',
    mint_status: spec.mintStatus ?? (s.mintDisposition === 'eligible' ? 'eligible' : 'record_only'),
    mint_disposition: s.mintDisposition,
    attestationDepth: 'software',
    corroboration_status: 'none',
    corroboration_received_at: null,
    economic_snapshot: s,
    economic_snapshot_hash: hashRecordEconomicSnapshot(s),
    record_points_atomic: s.recordPointsAtomic,
    beneficiary_wallet_id: spec.beneficiary ?? null,
  } as unknown as PEHistoryDocument;
}

function context(num = 1n, den = 3n): CurrentSettlementProjectionContext {
  return { projectedAtMs: NOW, globalMintRate: disclosedRationalFactor(num, den, 'test', 'block:1') };
}

function referenceFold(
  rows: readonly PEHistoryDocument[],
  userId: string,
  settlementProjection: CurrentSettlementProjectionContext | null,
): EconomicAccrualProjection {
  const pairs: Array<{ row: PEHistoryDocument; role: 'contributor' | 'beneficiary' }> = [];
  for (const r of rows) {
    if (r.userId === userId) pairs.push({ row: r, role: 'contributor' });
    if (r.beneficiary_wallet_id === userId) pairs.push({ row: r, role: 'beneficiary' });
  }
  return foldEconomicAccrualRows(pairs, { nowMs: NOW, settlementProjection });
}

const FIELDS: ReadonlyArray<keyof EconomicAccrualProjection> = [
  'totalRecordPointsAtomic', 'recordPointsByCategoryAtomic', 'totalCurrentSettlementProjectionAtomic',
  'currentSettlementProjectionByCategoryAtomic', 'exactGenesisReservedGrossAtomic',
  'exactGenesisReservedGrossByCategoryAtomic', 'totalPEs', 'weeklyPEs', 'pesByCategory',
  'integrityFailures', 'projectionFailures',
];

function pick(p: EconomicAccrualProjection): Record<string, unknown> {
  return Object.fromEntries(FIELDS.map((f) => [f, p[f]]));
}

/** Live acts: eligible, minted, record-only, a beneficiary leg to user-1, a foreign act. */
function liveRows(): PEHistoryDocument[] {
  return [
    row({ peId: 'live-1', ageMs: 2 * DAY }),
    row({ peId: 'live-2', ageMs: DAY, mintStatus: 'minted' }),
    row({ peId: 'live-3', ageMs: 3 * DAY, mintStatus: 'record_only', category: 'commerce' }),
    row({ peId: 'live-ben', ageMs: 4 * DAY, userId: 'agent-7', beneficiary: 'user-1' }),
    row({ peId: 'live-foreign', ageMs: 5 * DAY, userId: 'user-2' }),
    row({ peId: 'live-4', ageMs: 1000 }),
  ];
}

/**
 * Keep these acts as the single-lane cut keeps them: on their batch's act page (one per actor),
 * with no act key. `keepKeys` leaves the act keys in place too (an act present in both homes).
 */
function moveToActPages(fake: FakeFirestore, peIds: readonly string[], keepKeys = false): string[] {
  const byActor = new Map<string, MeterActKeyDoc[]>();
  for (const peId of peIds) {
    const key = fake.store.get(`${METER_ACT_KEYS_COLLECTION}/${peId}`) as unknown as MeterActKeyDoc;
    if (!key) throw new Error(`no act key ${peId}`);
    if (!keepKeys) fake.store.delete(`${METER_ACT_KEYS_COLLECTION}/${peId}`);
    byActor.set(key.actor_id, [...(byActor.get(key.actor_id) ?? []), key]);
  }
  const written: string[] = [];
  for (const [actorId, keys] of byActor) {
    const batchHash = actorId.padEnd(64, 'c').slice(0, 64);
    for (const page of buildActPages({ batchHash, actorId, deviceId: 'dev_test', keys })) {
      const path = `${METER_BATCH_ACTS_COLLECTION}/${meterActPageId(batchHash, page.page)}`;
      fake.store.set(path, page as unknown as Record<string, unknown>);
      written.push(path);
    }
  }
  return written;
}

describe('readEconomicAccrualProjection on the meter — parity with the pure fold', () => {
  it('stored totals + the live act-key tail equal the reference fold, field by field', async () => {
    const fake = createFakeFirestore();
    const rows = await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const trace = emptyAggregateReadTrace();
    const read = await readEconomicAccrualProjection(db(fake), 'user-1', {
      nowMs: NOW, verifyLegacyTail: true, settlementProjection: context(),
    }, trace);
    const fold = referenceFold(rows, 'user-1', context());
    // Non-vacuous: real rows on both roles, real value projected.
    expect(read.totalPEs).toBe(5); // 6 seeded − 1 foreign
    expect(BigInt(read.totalCurrentSettlementProjectionAtomic!)).toBeGreaterThan(0n);
    expect(trace.tailActKeys).toBe(5); // 4 contributor keys + 1 beneficiary key, paged one by one
    expect(pick(read)).toEqual(pick(fold));
  });

  it('single-lane acts on act pages are in the live tail, as contributor and as beneficiary', async () => {
    const fake = createFakeFirestore();
    const rows = await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const pages = moveToActPages(fake, ['live-1', 'live-ben']);
    expect(pages).toHaveLength(2); // user-1's page, and agent-7's page naming user-1 as beneficiary
    const trace = emptyAggregateReadTrace();
    const read = await readEconomicAccrualProjection(db(fake), 'user-1', {
      nowMs: NOW, verifyLegacyTail: true, settlementProjection: context(),
    }, trace);
    expect(trace.tailActKeys).toBe(5); // 3 act keys + 2 page acts
    expect(pick(read)).toEqual(pick(referenceFold(rows, 'user-1', context())));
  });

  it('RED: with the act pages gone the same read misses those acts (the page acts carry value)', async () => {
    const fake = createFakeFirestore();
    const rows = await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    for (const path of moveToActPages(fake, ['live-1', 'live-ben'])) fake.store.delete(path);
    const trace = emptyAggregateReadTrace();
    const read = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW, verifyLegacyTail: true, settlementProjection: context() }, trace);
    const fold = referenceFold(rows, 'user-1', context());
    expect(trace.tailActKeys).toBe(3);
    expect(BigInt(read.totalCurrentSettlementProjectionAtomic!)).toBeLessThan(BigInt(fold.totalCurrentSettlementProjectionAtomic!));
  });

  it('an act on both an act key and an act page is projected once', async () => {
    const fake = createFakeFirestore();
    const rows = await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    moveToActPages(fake, ['live-1', 'live-ben'], true);
    const trace = emptyAggregateReadTrace();
    const read = await readEconomicAccrualProjection(db(fake), 'user-1', {
      nowMs: NOW, verifyLegacyTail: true, settlementProjection: context(),
    }, trace);
    expect(trace.tailActKeys).toBe(5);
    expect(pick(read)).toEqual(pick(referenceFold(rows, 'user-1', context())));
  });

  it('a row whose act key expired still counts in the frozen sums; the tail covers only live keys', async () => {
    const fake = createFakeFirestore();
    // An aggregate whose watermark already sits at W: rows at or below it are frozen at commit.
    const W = NOW - 40 * DAY;
    const seeded = emptyAggregateDocument('user-1');
    seeded.roles.contributor.frozen_through_ms = W;
    fake.store.set(`${ECONOMIC_AGGREGATE_COLLECTION}/user-1`, seeded as unknown as Record<string, unknown>);
    // Old acts: their act keys are gone (TTL), only their aggregate contribution remains.
    const old = await seedMeteredRows(fake, [
      row({ peId: 'old-1', ageMs: 45 * DAY }),
      row({ peId: 'old-2', ageMs: 50 * DAY, category: 'agent' }),
    ], NOW, { withActKeys: false, legacyLiveTail: true });
    const live = await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const read = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW, verifyLegacyTail: true, settlementProjection: context() });
    const fold = referenceFold([...old, ...live], 'user-1', context());
    expect(read.totalPEs).toBe(7);
    expect(pick(read)).toEqual(pick(fold));
  });

  it('the tail reads each act key\'s CURRENT row (a corroboration landing on it, a minted writeback)', async () => {
    const fake = createFakeFirestore();
    const rows = await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const before = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW, verifyLegacyTail: true, settlementProjection: context(1n, 1n) });
    // Settlement flips live-1 to minted through the ONE mutation primitive (aggregate delta too).
    const outcome = await mutatePeHistoryRowWithAggregate(
      db(fake) as unknown as Parameters<typeof mutatePeHistoryRowWithAggregate>[0],
      'live-1', { mint_status: 'minted' }, { nowMs: NOW },
    );
    expect(outcome.outcome).toBe('applied');
    const after = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW, verifyLegacyTail: true, settlementProjection: context(1n, 1n) });
    expect(BigInt(after.totalCurrentSettlementProjectionAtomic!))
      .toBe(BigInt(before.totalCurrentSettlementProjectionAtomic!) - 10n * UNIT);
    const current = rows.map((r) => (r.peId === 'live-1' ? { ...r, mint_status: 'minted' } as PEHistoryDocument : r));
    expect(pick(after)).toEqual(pick(referenceFold(current, 'user-1', context(1n, 1n))));
  });

  it('with no projection context the totals still equal the fold and no tail is read', async () => {
    const fake = createFakeFirestore();
    const rows = await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const trace = emptyAggregateReadTrace();
    const read = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW }, trace);
    expect(trace.tailActKeys).toBe(0);
    expect(read.currentSettlementProjectionUnavailableReason).toBe('factors_not_supplied');
    expect(pick(read)).toEqual(pick(referenceFold(rows, 'user-1', null)));
  });

  it('an identity with no aggregate yet reads as empty totals (no backfill, no fold fall-back)', async () => {
    const fake = createFakeFirestore();
    const read = await readEconomicAccrualProjection(db(fake), 'user-9', { nowMs: NOW, settlementProjection: context() });
    expect(read.totalPEs).toBe(0);
    expect(read.totalCurrentSettlementProjectionAtomic).toBe('0');
  });

  it('refuses an open projection on a request without reading any retained acts', async () => {
    const fake = createFakeFirestore();
    await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const collections = jest.spyOn(fake, 'collection');
    await expect(readEconomicAccrualProjection(db(fake), 'user-1', {
      nowMs: NOW, settlementProjection: context(),
    })).rejects.toThrow('economic_aggregate_projection_pending');
    expect(collections).not.toHaveBeenCalledWith(METER_ACT_KEYS_COLLECTION);
    expect(collections).not.toHaveBeenCalledWith(METER_BATCH_ACTS_COLLECTION);
  });
});

describe('RED controls', () => {
  it('RED: a planted legacy pe_history row is never read', async () => {
    const fake = createFakeFirestore();
    await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const clean = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW, verifyLegacyTail: true, settlementProjection: context() });
    const legacy = row({ peId: 'legacy-1', ageMs: DAY });
    fake.store.set(`pe_history/${legacy.peId}`, {
      ...(legacy as unknown as Record<string, unknown>),
      economic_aggregate_applied: ECONOMIC_AGGREGATE_SCHEMA_VERSION,
    });
    const withLegacy = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW, verifyLegacyTail: true, settlementProjection: context() });
    expect(pick(withLegacy)).toEqual(pick(clean));
  });

  it('RED: an UNMARKED act key (in no total) is never projected; the same key marked is', async () => {
    const fake = createFakeFirestore();
    await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const base = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW, verifyLegacyTail: true, settlementProjection: context(1n, 1n) });
    const stray = row({ peId: 'stray', ageMs: DAY }); // eligible, unmarked
    seedActKeys(fake, [stray as unknown as Record<string, unknown>]);
    const unmarked = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW, verifyLegacyTail: true, settlementProjection: context(1n, 1n) });
    expect(unmarked.totalCurrentSettlementProjectionAtomic).toBe(base.totalCurrentSettlementProjectionAtomic);
    // CONTROL: mark it, and the tail does project it — the guard above is not vacuous.
    const key = fake.store.get(`${METER_ACT_KEYS_COLLECTION}/stray`)!;
    fake.store.set(`${METER_ACT_KEYS_COLLECTION}/stray`, {
      ...key,
      row: { ...(key.row as Record<string, unknown>), economic_aggregate_applied: ECONOMIC_AGGREGATE_SCHEMA_VERSION },
    });
    const marked = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW, verifyLegacyTail: true, settlementProjection: context(1n, 1n) });
    expect(BigInt(marked.totalCurrentSettlementProjectionAtomic!))
      .toBe(BigInt(base.totalCurrentSettlementProjectionAtomic!) + 10n * UNIT);
  });

  it('RED: a wrong stored total makes the read differ from the fold (parity is not vacuous)', async () => {
    const fake = createFakeFirestore();
    const rows = await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const key = `${ECONOMIC_AGGREGATE_COLLECTION}/user-1`;
    const stored = fake.store.get(key)!;
    (stored.roles as Record<string, Record<string, unknown>>).contributor.record_points_atomic = '1';
    fake.store.set(key, stored);
    const read = await readEconomicAccrualProjection(db(fake), 'user-1', { nowMs: NOW, verifyLegacyTail: true, settlementProjection: context() });
    expect(read.totalRecordPointsAtomic).not.toBe(referenceFold(rows, 'user-1', context()).totalRecordPointsAtomic);
  });
});

describe('readAggregateMintStatusCounts — unminted / minted from the running total', () => {
  it('counts acts by current status and follows a status transition', async () => {
    const fake = createFakeFirestore();
    await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const before = await readAggregateMintStatusCounts(db(fake), 'user-1');
    expect(before).toEqual({ eligible: 2, minted: 1, record_only: 1 }); // live-1, live-4 / live-2 / live-3
    await mutatePeHistoryRowWithAggregate(
      db(fake) as unknown as Parameters<typeof mutatePeHistoryRowWithAggregate>[0],
      'live-4', { mint_status: 'minted' }, { nowMs: NOW },
    );
    // RED-style: the transition MOVES the counts (a total that ignored it would read 2/1).
    expect(await readAggregateMintStatusCounts(db(fake), 'user-1')).toEqual({ eligible: 1, minted: 2, record_only: 1 });
  });

  it('an identity without an aggregate has no counts', async () => {
    expect(await readAggregateMintStatusCounts(db(createFakeFirestore()), 'nobody')).toEqual({});
  });
});

describe('closed live tails: the read is the aggregate alone, whatever the act volume', () => {
  const dropActKeys = async (fake: FakeFirestore): Promise<void> => {
    for (const id of meterActIds(fake.store)) await fake.collection(METER_ACT_KEYS_COLLECTION).doc(id).delete();
  };
  const read = (fake: FakeFirestore, trace = emptyAggregateReadTrace(), verifyLegacyTail = false) =>
    readEconomicAccrualProjection(db(fake), 'user-1', {
      nowMs: NOW, settlementProjection: context(), verifyLegacyTail,
    }, trace);

  it('a new identity is born closed: no act is read, and the result equals the reference fold', async () => {
    const fake = createFakeFirestore();
    const rows = await seedMeteredRows(fake, liveRows(), NOW);
    const trace = emptyAggregateReadTrace();
    const result = await read(fake, trace);
    expect(trace.openTailRoles).toBe(0);
    expect(trace.tailActKeys).toBe(0);
    expect(BigInt(result.totalCurrentSettlementProjectionAtomic!)).toBeGreaterThan(0n); // non-vacuous
    expect(pick(result)).toEqual(pick(referenceFold(rows, 'user-1', context())));
    // No act is read at all: the same read with every act key gone is unchanged.
    await dropActKeys(fake);
    expect(pick(await read(fake))).toEqual(pick(result));
  });

  it('RED control: an OPEN (pre-close) tail does read its acts — dropping them loses value', async () => {
    const fake = createFakeFirestore();
    await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const trace = emptyAggregateReadTrace();
    const open = await read(fake, trace, true);
    expect(trace.openTailRoles).toBeGreaterThan(0);
    await dropActKeys(fake);
    expect(BigInt((await read(fake, undefined, true)).totalCurrentSettlementProjectionAtomic!))
      .toBeLessThan(BigInt(open.totalCurrentSettlementProjectionAtomic!));
  });

  it('closing a pre-close tail keeps every number, and the closed read no longer reads acts', async () => {
    const fake = createFakeFirestore();
    const rows = await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const before = await read(fake, undefined, true);
    for (const identity of ['user-1', 'agent-7', 'user-2']) for (const role of ['contributor', 'beneficiary'] as const) {
      const { outcome } = await closeLiveTail(db(fake), identity, role, { apply: true });
      expect(['closed', 'already_closed']).toContain(outcome);
    }
    const trace = emptyAggregateReadTrace();
    const after = await read(fake, trace);
    expect(trace.openTailRoles).toBe(0);
    expect(pick(after)).toEqual(pick(before));
    expect(pick(after)).toEqual(pick(referenceFold(rows, 'user-1', context())));
    await dropActKeys(fake);
    expect(pick(await read(fake))).toEqual(pick(before));
  });

  it('closing refuses a fold a writer overtook, and folds again (version check)', async () => {
    const fake = createFakeFirestore();
    const rows = await seedMeteredRows(fake, liveRows(), NOW, { legacyLiveTail: true });
    const late = row({ peId: 'late-1', ageMs: 500 });
    let folds = 0;
    const { outcome } = await closeLiveTail(db(fake), 'user-1', 'contributor', {
      apply: true,
      afterFold: async () => {
        folds += 1;
        // A batch commit lands between the fold and the closing transaction (once).
        if (folds === 1) await seedMeteredRows(fake, [late], NOW, { legacyLiveTail: true });
      },
    });
    expect(outcome).toBe('closed');
    expect(folds).toBe(2); // the first fold was refused and the tail folded again
    await closeLiveTail(db(fake), 'user-1', 'beneficiary', { apply: true });
    expect(pick(await read(fake))).toEqual(pick(referenceFold([...rows, late], 'user-1', context())));
  });

  it('a corroboration landing on a closed act moves the stored sums with it', async () => {
    const fake = createFakeFirestore();
    const lifted = row({ peId: 'lift-1', ageMs: DAY, actionType: 'compute_session' });
    const rows = await seedMeteredRows(fake, [lifted, ...liveRows()], NOW);
    const before = await read(fake);
    const { recordMeterIncumbentCorroboration } = await import('../../meter/meter-corroboration');
    await recordMeterIncumbentCorroboration(db(fake), { incumbentPeId: 'lift-1', corroboratingPeId: 'second-witness', status: 'peer_verified', nowMs: NOW });
    const current = rows.map((r) => (r.peId === 'lift-1'
      ? { ...r, corroboration_status: 'peer_verified', corroboration_source: 'second-witness', corroboration_received_at: NOW } as PEHistoryDocument
      : r));
    const after = await read(fake);
    // Non-vacuous: the corroboration lifted the act's settlement input.
    expect(BigInt(after.totalCurrentSettlementProjectionAtomic!)).toBeGreaterThan(BigInt(before.totalCurrentSettlementProjectionAtomic!));
    expect(pick(after)).toEqual(pick(referenceFold(current, 'user-1', context())));
  });

  it('the Earn read takes an agent\'s share from its human\'s aggregate, equal to folding the agent\'s acts', async () => {
    const fake = createFakeFirestore();
    const agentRows = [
      row({ peId: 'ben-1', ageMs: DAY, userId: 'agent-7', beneficiary: 'user-1', agentShareBps: 2000 }),
      row({ peId: 'ben-2', ageMs: 2 * DAY, userId: 'agent-7', beneficiary: 'user-1', category: 'agent', agentShareBps: 2000 }),
      row({ peId: 'ben-other', ageMs: DAY, userId: 'agent-7', beneficiary: 'user-9', agentShareBps: 2000 }),
      row({ peId: 'ben-8', ageMs: DAY, userId: 'agent-8', beneficiary: 'user-1', agentShareBps: 2000 }),
    ];
    await seedMeteredRows(fake, agentRows, NOW, { legacyLiveTail: true });
    const earn = async (verifyLegacyTail = false) => (await fetchAgentPEActivity(db(fake), 'agent-7', 5, {
      beneficiaryUserId: 'user-1', projectionContext: context(), verifyLegacyTail,
    })).beneficiary?.projectedPendingPvtAtomic;
    const folded = await earn(true); // open tail: folds agent-7's live acts
    expect(BigInt(folded!)).toBeGreaterThan(0n);
    await closeLiveTail(db(fake), 'user-1', 'beneficiary', { apply: true });
    expect(await earn()).toBe(folded);
    await dropActKeys(fake);
    expect(await earn()).toBe(folded); // one point read: no act is read
  });

  it('a born-closed human keeps each agent\'s share from the first act, with no close step', async () => {
    const agentRows = [
      row({ peId: 'bc-1', ageMs: DAY, userId: 'agent-7', beneficiary: 'user-1', agentShareBps: 2000 }),
      row({ peId: 'bc-2', ageMs: 2 * DAY, userId: 'agent-7', beneficiary: 'user-1', agentShareBps: 3000 }),
      row({ peId: 'bc-8', ageMs: DAY, userId: 'agent-8', beneficiary: 'user-1', agentShareBps: 2000 }),
    ];
    const earn = async (fake: FakeFirestore, verifyLegacyTail = false) => (await fetchAgentPEActivity(db(fake), 'agent-7', 5, {
      beneficiaryUserId: 'user-1', projectionContext: context(), verifyLegacyTail,
    })).beneficiary?.projectedPendingPvtAtomic;
    const legacy = createFakeFirestore();
    await seedMeteredRows(legacy, agentRows, NOW, { legacyLiveTail: true });
    const folded = await earn(legacy, true);
    expect(BigInt(folded!)).toBeGreaterThan(0n);
    const born = createFakeFirestore();
    await seedMeteredRows(born, agentRows, NOW);
    expect(await earn(born)).toBe(folded);
  });

  it('an act moved into batch economics moves its agent\'s share from the act to the batch total', async () => {
    const fake = createFakeFirestore();
    const act = { ...row({ peId: 'cmp-1', ageMs: DAY, userId: 'agent-7', beneficiary: 'user-1', agentShareBps: 2000 }),
      economic_aggregate_applied: 'pe-economic-aggregate/v1' } as unknown as PEHistoryDocument;
    const { EconomicAggregateWriter, parseAggregateDocument: parse, ECONOMIC_AGGREGATE_COLLECTION: COL } = await import('./economic-aggregate');
    const { projectCurrentSettlementInputAtomic } = await import('./economic-projection');
    const share = projectCurrentSettlementInputAtomic(act, 'beneficiary', NOW)!;
    expect(share.rated).toBeGreaterThan(0n);
    const byActor = () => parse('user-1', fake.store.get(`${COL}/user-1`))!.roles.beneficiary.beneficiary_input_rated_by_actor_atomic ?? {};
    await fake.runTransaction(async (txn) => {
      const writer = new EconomicAggregateWriter(fake as never, txn as never, NOW);
      await writer.load(EconomicAggregateWriter.identitiesOf(act));
      writer.applyRow(act, 1);
      writer.commit();
    });
    expect(byActor()).toEqual({ 'agent-7': share.rated.toString() });
    await fake.runTransaction(async (txn) => {
      const writer = new EconomicAggregateWriter(fake as never, txn as never, NOW);
      await writer.load(EconomicAggregateWriter.identitiesOf(act));
      writer.detachRetainedProjection(act);
      writer.applyBatchPending('user-1', 'beneficiary', 'wallet', share.rated, share.fixed, 1, 1, false, 'agent-7');
      writer.commit();
    });
    expect(byActor()).toEqual({ 'agent-7': share.rated.toString() }); // left the act, arrived as the batch total
    await fake.runTransaction(async (txn) => {
      const writer = new EconomicAggregateWriter(fake as never, txn as never, NOW);
      await writer.load(['user-1']);
      writer.applyBatchPending('user-1', 'beneficiary', 'wallet', share.rated, share.fixed, 1, -1, true, 'agent-7');
      writer.commit();
    });
    expect(byActor()).toEqual({}); // the batch settled: nothing pending for the agent
  });

});
