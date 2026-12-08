/**
 * Close an identity role's live tail, once (see `LIVE_TAIL_CLOSED_MS`).
 *
 * The accrual read and the Earn tab's per-agent projection used to fold an identity's live act keys
 * on every cache miss, so their time and reads grew with the identity's act volume. Every change to
 * an act's priced row now moves its identities' aggregates; a CLOSED role's projection is entirely
 * in its stored sums. A role that has never counted an act closes the first time the writer loads
 * it. This closes one that has: fold the role's live tail exactly as the read does (marked rows
 * above the watermark, priced by `rowContribution`), and for a beneficiary role build the
 * per-acting-identity input the Earn read uses (every live act naming the identity, plus every
 * unsettled priced batch total naming it). Then, in a transaction, re-read the aggregate: if its
 * `version` moved, something changed an act this identity counts — fold again; otherwise add the
 * tail to the frozen sums, set the per-actor input and close the watermark. Nothing about any act
 * is stored; only the identity's aggregate changes.
 */

import type { Firestore } from 'firebase-admin/firestore';
import type { PEHistoryDocument } from '../../../pe-history';
import { streamLiveActKeys } from '../../meter/owner-reads';
import type { BatchEconomicTotal } from '../../meter/batch-economics';
import {
  ECONOMIC_AGGREGATE_COLLECTION,
  ECONOMIC_AGGREGATE_SCHEMA_VERSION,
  LIVE_TAIL_CLOSED_MS,
  isAggregateMarked,
  parseAggregateDocument,
  parseSignedAtomic,
  rowContribution,
  type AggregateRole,
  type RoleAggregate,
} from './economic-aggregate';
import { projectCurrentSettlementInputAtomic } from './economic-projection';

const MAX_ATTEMPTS = 8;

export interface TailFold {
  pes: number;
  failures: number;
  rated: Record<string, bigint>;
  fixed: Record<string, bigint>;
  /** Beneficiary role only: input by acting identity (Earn). */
  actorRated: Record<string, bigint>;
  actorFixed: Record<string, bigint>;
}

function add(record: Record<string, bigint>, key: string, value: bigint): void {
  record[key] = (record[key] ?? 0n) + value;
}

function atomicRecord(record: Record<string, bigint>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) if (value !== 0n) out[key] = value.toString(10);
  return out;
}

function mergeAtomic(stored: Record<string, string>, delta: Record<string, bigint>): Record<string, string> {
  const merged: Record<string, bigint> = {};
  for (const [key, raw] of Object.entries(stored)) add(merged, key, parseSignedAtomic(raw));
  for (const [key, value] of Object.entries(delta)) add(merged, key, value);
  return atomicRecord(merged);
}

/** The read's own tail fold (economic-aggregate-read.ts), plus the Earn read's per-agent input. */
export async function foldLiveTail(db: Firestore, identity: string, role: AggregateRole, agg: RoleAggregate, nowMs: number): Promise<TailFold> {
  const fold: TailFold = { pes: 0, failures: 0, rated: {}, fixed: {}, actorRated: {}, actorFixed: {} };
  await streamLiveActKeys(db, role === 'contributor' ? 'actor_id' : 'beneficiary_id', identity, 0, (key) => {
    const row = key.row;
    if (row === null || typeof row !== 'object') return;
    if (role === 'beneficiary' && row.beneficiary_wallet_id === identity && typeof row.userId === 'string' && row.userId.length > 0) {
      const input = projectCurrentSettlementInputAtomic(row as unknown as PEHistoryDocument, 'beneficiary', nowMs);
      if (input !== null) { add(fold.actorRated, row.userId, input.rated); add(fold.actorFixed, row.userId, input.fixed); }
    }
    if (!(key.timestamp > agg.frozen_through_ms) || !isAggregateMarked(row)) return;
    const c = rowContribution(row as unknown as PEHistoryDocument, role, nowMs);
    if (c.integrityFailure) return;
    fold.pes += 1;
    if (c.settlementInput === null) { fold.failures += 1; return; }
    add(fold.rated, c.category, c.settlementInput.rated);
    add(fold.fixed, c.category, c.settlementInput.fixed);
  });
  if (role === 'beneficiary') {
    const batches = await db.collection('meter_batches_v1').where('per_batch_pricing', '==', true).where('economic_settled', '==', false).get();
    for (const batch of batches.docs) {
      const data = batch.data();
      for (const total of (data.economic_totals ?? []) as BatchEconomicTotal[]) {
        if (total.role !== 'beneficiary' || total.identity !== identity) continue;
        add(fold.actorRated, String(data.actor_id), BigInt(total.rated));
        add(fold.actorFixed, String(data.actor_id), BigInt(total.fixed));
      }
    }
  }
  return fold;
}

export type CloseLiveTailOutcome = 'already_closed' | 'closed' | 'would_close' | 'contended';

export async function closeLiveTail(
  db: Firestore,
  identity: string,
  role: AggregateRole,
  options: {
    readonly apply: boolean;
    /** Tests only: runs between the fold and the closing transaction (a concurrent writer). */
    readonly afterFold?: () => Promise<void>;
  },
): Promise<{ outcome: CloseLiveTailOutcome; fold?: TailFold }> {
  const ref = db.collection(ECONOMIC_AGGREGATE_COLLECTION).doc(identity);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const snap = await ref.get();
    const parsed = snap.exists ? parseAggregateDocument(identity, snap.data()) : null;
    if (parsed === null) return { outcome: 'already_closed' };
    const agg = parsed.roles[role];
    if (agg.frozen_through_ms >= LIVE_TAIL_CLOSED_MS) return { outcome: 'already_closed' };
    const nowMs = Date.now();
    const fold = await foldLiveTail(db, identity, role, agg, nowMs);
    if (!options.apply) return { outcome: 'would_close', fold };
    await options.afterFold?.();
    const done = await db.runTransaction(async (txn) => {
      const fresh = await txn.get(ref);
      const current = fresh.exists ? parseAggregateDocument(identity, fresh.data()) : null;
      if (current === null || current.version !== parsed.version) return false;
      const prior = current.roles[role];
      const next: RoleAggregate = {
        ...prior,
        frozen_through_ms: LIVE_TAIL_CLOSED_MS,
        frozen_pes: prior.frozen_pes + fold.pes,
        frozen_projection_failures: prior.frozen_projection_failures + fold.failures,
        frozen_projection_rated_atomic: (parseSignedAtomic(prior.frozen_projection_rated_atomic) + Object.values(fold.rated).reduce((a, b) => a + b, 0n)).toString(10),
        frozen_projection_fixed_atomic: (parseSignedAtomic(prior.frozen_projection_fixed_atomic) + Object.values(fold.fixed).reduce((a, b) => a + b, 0n)).toString(10),
        frozen_projection_rated_by_category_atomic: mergeAtomic(prior.frozen_projection_rated_by_category_atomic, fold.rated),
        frozen_projection_fixed_by_category_atomic: mergeAtomic(prior.frozen_projection_fixed_by_category_atomic, fold.fixed),
        ...(role === 'beneficiary' ? {
          beneficiary_input_rated_by_actor_atomic: atomicRecord(fold.actorRated),
          beneficiary_input_fixed_by_actor_atomic: atomicRecord(fold.actorFixed),
        } : {}),
      };
      txn.set(ref, {
        ...current,
        schema_version: ECONOMIC_AGGREGATE_SCHEMA_VERSION,
        roles: { ...current.roles, [role]: next },
        version: current.version + 1,
        updated_at_ms: nowMs,
      } as unknown as Record<string, unknown>);
      return true;
    });
    if (done) return { outcome: 'closed', fold };
  }
  return { outcome: 'contended' };
}

