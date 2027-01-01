/**
 * Agent PE activity — the ONE live-count source, on the PE meter.
 *
 * An agent's PE count is shown on several surfaces (the AgentHub card, the AgentDetail screen,
 * the Earn hub, the directory, bonds, invites, the Commons profile). They all read it here so
 * every surface shows the SAME number (never a redeclared count with drifted semantics).
 *
 * PE METER : the relay no longer stores PEs, so nothing here reads a
 * per-PE collection or walks an agent's history:
 * - the count is the agent's running total (`actor_stats_v1.pe_count`, applied once per act);
 * - the beneficiary view's count is the human's running total of this agent's acts that named
 *   them as beneficiary (`actor_meter_totals_v1`). The human's economic aggregate holds the
 *   agent's current inputs for the same pending settlement projection the dashboard uses.
 * Recent activity is filed on the owner's device.
 * There is no `hidden` flag any more: hiding a PE is a display choice on the owner's device.
 */

import { FieldPath, type DocumentSnapshot, type Firestore } from 'firebase-admin/firestore';
import { humanReceived } from '../pvt/policy/received-share';
import { pendingBatchTotals } from '../meter/batch-economics';
import type { PEHistoryDocument } from '../../pe-history';
import { ACTOR_METER_TOTALS_COLLECTION } from '../meter/actor-meter-totals';
import { rawPrivateFirestore } from '../provenance/private-store';
import {
  ECONOMIC_AGGREGATE_COLLECTION,
  isLiveTailClosed,
  parseAggregateDocument,
  parseSignedAtomic,
} from '../pvt/policy/economic-aggregate';
import {
  readActorPeCount,
  streamLiveActKeys,
} from '../meter/owner-reads';
import {
  addSettlementInput,
  applyGlobalMintRate,
  formatPvtAtomic,
  projectCurrentSettlementInputAtomic,
  projectCurrentSettlementPEAtomic,
  ZERO_SETTLEMENT_INPUT,
  type CurrentSettlementProjectionContext,
  type SettlementInputAtomic,
} from '../pvt/policy/economic-projection';

export interface AgentPEEntry {
  peId: string | null;
  actionType: string | null;
  timestamp: number | null;
  mintStatus: string | null;
  /** Always null: the relay keeps no PE content (the description lives on the owner's device). */
  description: string | null;
  /**
   * The linked human's projected BENEFICIARY settlement PVT for THIS PE (formatted display
   * string), or null. Present only when the caller passes a `beneficiaryUserId` + a live
   * projection context AND this row names that human as its beneficiary. Eligible-only and
   * PENDING; NEVER a record-points value.
   */
  beneficiaryProjectionPvt?: string | null;
}

/**
 * The linked human's beneficiary earnings from ONE agent. DISPLAY/READ-ONLY: every number is the
 * eligible-only settlement projection the dashboard already serves, derived from
 * the per-PE split SEALED at record time through the ONE projection path in
 * `economic-projection.ts` never a re-derived split, never a record-points sum.
 */
export interface AgentBeneficiarySummary {
  /** The agent's acts that named this human as beneficiary (running total). */
  peCount: number;
  /**
   * Sum of the human's PENDING (eligible, not-yet-minted) beneficiary projection across the
   * agent's live acts, formatted. Null when no live settlement factor is available (fail-closed).
   * Rate applied ONCE to the summed rate-free inputs, never per row.
   */
  projectedPendingPvt: string | null;
  projectedPendingPvtAtomic: string | null;
}

export interface AgentPEActivity {
  peCount: number;
  entries: AgentPEEntry[];
  /** Present only when the caller asked for the linked-human beneficiary view. */
  beneficiary?: AgentBeneficiarySummary;
}

/** These two totals use native documents. Request only the current agent's fields. */
async function readBeneficiaryTotals(
  db: Firestore,
  collection: typeof ACTOR_METER_TOTALS_COLLECTION | typeof ECONOMIC_AGGREGATE_COLLECTION,
  identity: string,
  fields: Array<FieldPath | string>,
): Promise<DocumentSnapshot> {
  const raw = rawPrivateFirestore(db);
  const ref = raw.collection(collection).doc(identity);
  if (raw === db) return ref.get();
  const [snap] = await raw.getAll(ref, { fieldMask: fields });
  return snap;
}

export async function fetchAgentPEActivity(
  db: Firestore,
  agentId: string,
  limit: number,
  opts?: {
    /** The linked human's user id — the beneficiary key on the agent's rows. */
    readonly beneficiaryUserId?: string | null;
    /** Live PVT9-native settlement factors; `null` = fail-closed → projection numbers null. */
    readonly projectionContext?: CurrentSettlementProjectionContext | null;
    /** Offline migration parity only. Relay requests use the human's stored per-agent sums. */
    readonly verifyLegacyTail?: boolean;
  },
): Promise<AgentPEActivity> {
  const beneficiaryUserId = opts?.beneficiaryUserId ?? null;
  const projectionContext = opts?.projectionContext ?? null;
  // Defensive: only price rows that name THIS human as beneficiary. A row beneficiaried to a
  // PRIOR human (link changed) must never count toward the current human's earnings.
  const isForThisHuman = (row: Record<string, unknown>): boolean =>
    beneficiaryUserId !== null && row.beneficiary_wallet_id === beneficiaryUserId;

  const peCount = await readActorPeCount(db, agentId);
  // Act bodies and recent history are read from the owner's permanent store.
  const entries: AgentPEEntry[] = [];

  let beneficiary: AgentBeneficiarySummary | undefined;
  if (beneficiaryUserId !== null) {
    const totals = await readBeneficiaryTotals(db, ACTOR_METER_TOTALS_COLLECTION, beneficiaryUserId, [
      new FieldPath('beneficiary_acts_by_agent', agentId),
    ]);
    const count: unknown = totals.data()?.beneficiary_acts_by_agent?.[agentId];
    let projectedPendingPvtAtomic: string | null = null;
    if (projectionContext !== null) {
      // Sum the RATE-FREE inputs and apply the mint rate ONCE (the rounding rule in
      // economic-projection.ts) — never per row.
      //
      // The human's aggregate keeps this agent's share already summed (its beneficiary input by
      // acting identity: every retained act naming the human, and every unsettled batch total),
      // so once the human's beneficiary role is closed this is one point read, whatever the
      // agent's act volume. Live acts are read only by the offline migration comparison.
      let inputSum: SettlementInputAtomic | null = null;
      const human = await readBeneficiaryTotals(db, ECONOMIC_AGGREGATE_COLLECTION, beneficiaryUserId, [
        'schema_version',
        'roles.beneficiary.frozen_through_ms',
        'roles.beneficiary.total_pes',
        'roles.beneficiary.integrity_failures',
        new FieldPath('roles', 'beneficiary', 'beneficiary_input_rated_by_actor_atomic', agentId),
        new FieldPath('roles', 'beneficiary', 'beneficiary_input_fixed_by_actor_atomic', agentId),
      ]);
      const humanBeneficiary = human.exists ? parseAggregateDocument(beneficiaryUserId, human.data())?.roles.beneficiary ?? null : null;
      if (humanBeneficiary !== null && isLiveTailClosed(humanBeneficiary)) {
        inputSum = {
          rated: parseSignedAtomic(humanBeneficiary.beneficiary_input_rated_by_actor_atomic?.[agentId]),
          fixed: parseSignedAtomic(humanBeneficiary.beneficiary_input_fixed_by_actor_atomic?.[agentId]),
        };
      } else if (opts?.verifyLegacyTail === true) {
        let legacy: SettlementInputAtomic = ZERO_SETTLEMENT_INPUT;
        await streamLiveActKeys(db, 'actor_id', agentId, 0, (key) => {
          const row = key.row ?? {};
          if (!isForThisHuman(row)) return;
          const input = projectCurrentSettlementInputAtomic(
            row as unknown as PEHistoryDocument, 'beneficiary', projectionContext.projectedAtMs,
          );
          if (input !== null) legacy = addSettlementInput(legacy, input);
        });
        const batches = await db.collection('meter_batches_v1').where('actor_id', '==', agentId)
          .where('per_batch_pricing', '==', true).where('economic_settled', '==', false).get();
        for (const batch of batches.docs) {
          for (const total of pendingBatchTotals(batch.data())) {
            if (total.role === 'beneficiary' && total.identity === beneficiaryUserId) {
              legacy = addSettlementInput(legacy, { rated: BigInt(total.rated), fixed: BigInt(total.fixed) });
            }
          }
        }
        inputSum = legacy;
      } else if (!human.exists && !(typeof count === 'number' && count > 0)) {
        inputSum = ZERO_SETTLEMENT_INPUT;
      }
      if (inputSum !== null) {
        projectedPendingPvtAtomic = humanReceived(applyGlobalMintRate(inputSum, projectionContext.globalMintRate)).toString(10);
      }
    }
    beneficiary = {
      peCount: typeof count === 'number' && Number.isFinite(count) ? count : 0,
      projectedPendingPvt:
        projectedPendingPvtAtomic === null ? null : formatPvtAtomic(projectedPendingPvtAtomic, 1),
      projectedPendingPvtAtomic,
    };
  }

  return { peCount, entries, ...(beneficiary ? { beneficiary } : {}) };
}

/**
 * The agent's live PE count: its running total (`actor_stats_v1.pe_count`), one point read.
 * Name kept for its many callers (sessions list, directory, bonds, invites, Commons profiles).
 */
export async function countVisibleAgentPEs(db: Firestore, agentId: string): Promise<number> {
  return readActorPeCount(db, agentId);
}
