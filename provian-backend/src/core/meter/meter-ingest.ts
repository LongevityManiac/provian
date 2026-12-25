import { checkDeviceLaneFence, type FencedLane } from './device-lane-fence';
import { memoizeMonetaryActivationForBatch } from '../pvt/policy/runtime-monetary-policy';
import { NoveltyCounterConflictError, isNoveltyCounterCreateCollision } from './batch-pricing-counters';
import { primeBatchCommitClaims, mintOnceClaimDocId, isSparseClaimCollision } from '../pvt/mint-once-claim';
/**
 * PE METER — ingest one signed batch.
 *
 * 1. Shape: the wire format's own validator (recomputes `acts_root`; never trusts it).
 * 2. Chain: the batch extends this device's latest accepted batch (seq + prev_batch_hash) and its
 * acts continue the device's PE chain. The SAME batch re-sent is answered with its stored
 * receipt; anything else that does not extend the tip is refused. The relay keeps only the
 * latest batch per device. Actor-wide packed occurrence membership also prevents replay
 * from a second device.
 * 3. Each act is priced in memory by `recordPEAccrual` under every rule, in order (acts can
 * depend on each other: novelty ordinals, mint-once slots). An act the lane refuses
 * or that is dated in the future stays in the fingerprint and earns nothing; an act older
 * than 30 days is recorded into totals and does not mint.
 * 4. Sealed copies for the linked human are staged in the mailbox; the batch commits.
 */

import { actFactsOf } from './meter-act-key';
import { BatchOccurrences, bindBatchOccurrences } from './batch-occurrences';
import { BatchPricingCounters, retryNoveltyConflict } from './batch-pricing-counters';
import { repriceTakeoverRace } from './batch-takeovers';
import { isSingleLaneActType } from './act-witness-lanes';
import type { Firestore } from 'firebase-admin/firestore';
import { recordPEAccrual, type RecordPEAccrualParams } from '../../pvt-accrual';
import { ACCRUAL_ENDED_REASON, accrualEndedAt } from '../pvt/accrual-end-line';
import { commitMeterBatch, MeterPreconditionChangedError, MeterTipConflictError, type MeterTxnHook, type MeterModelUsageAct } from './meter-commit';
import type { ModelUsage } from '../provenance/model-usage';
import type { MeterActOutcome } from './meter-seal';
import type { SettlementDb } from '../pvt/settlement/durable-settlement-store';
import { stageSealedCopies, type PersonalObserverOrigin } from './pe-mailbox';
import { newBatchOriginEdges } from '../pvt/origin-pricing-inputs';
import {
  meterRelayPeId,
  METER_DEVICE_TIPS_COLLECTION,
  METER_MAX_FUTURE_SKEW_MS,
  METER_MIN_BATCH_INTERVAL_MS,
  type MeterBatchReceipt,
  type MeterDeviceTip,
} from './meter-store';
import {
  batchHashOf,
  MAX_ACTS_PER_BATCH,
  METER_GENESIS_PREV_HASH,
  METER_MINT_WINDOW_MS,
  validateBatchShape,
  verifyActChain,
  type ActRecord,
} from './meter-wire';

export type LaneActMapping =
  | {
    readonly ok: true;
    readonly params: RecordPEAccrualParams;
    readonly note?: string;
    /** The submitter's wallet id (kept in the act's facts for later verifiers). */
    readonly walletId?: string | null;
    /** Only the promise identifier from the authenticated mobile pricing projection. */
    readonly mobilePromiseId?: string;
    /** Model id(s) and token counts the act's lane observed (record-only; kept on the batch record). */
    readonly modelUsage?: ModelUsage | null;
    /** The device lane this act holds against the device's other model-response lane (`device-lane-fence.ts`). */
    readonly laneFence?: { readonly deviceId: string; readonly lane: FencedLane } | null;
  }
  | { readonly ok: false; readonly reason: string };

/** What a submitting surface supplies: who it is, and how one of its acts maps to pricing inputs. */
export interface MeterLane {
  readonly deviceId: string;
  readonly actorId: string;
  readonly agentTransit?: boolean;
  readonly personalObserver?: PersonalObserverOrigin;
  readonly requireLiveMailboxRecipient?: boolean;
  readonly linkedAgentWalletId?: string;
  /** Resolve a sealed copy's role alias (`linked_human` / `owner`) to a recipient key, or null. */
  resolveSealedRecipient(to: string): string | null;
  mapAct(act: ActRecord, relayPeId: string): Promise<LaneActMapping>;
  /** Lane state committed with the batch (e.g. the session-lineage registry). */
  extraWrites(): readonly { readonly ref: FirebaseFirestore.DocumentReference; readonly doc: object }[];
  /** Read-then-write lane state committed with the batch (approval claims, chain-record queue). */
  txnHooks?(): readonly MeterTxnHook[];
  /**
   * : this lane's batches are hash-chained and sequenced per device, so an act type
   * only this lane can witness (`act-witness-lanes.ts`) keeps no per-act document. The device and
   * phone batch lanes set it; a lane that leaves it unset keeps every act's key and claims.
   */
  readonly singleLaneCut?: boolean;
  /**
   * The device id is a label the caller chose (the phone names it in its own
   * wallet token), so the chain it names belongs to the actor that opened it. A batch for a chain
   * whose tip names another actor is refused before anything is read or priced.
   */
  readonly ownerBoundChain?: boolean;
}

export type MeterIngestResult =
  | { readonly status: 201 | 200; readonly body: MeterBatchReceipt }
  | { readonly status: 400 | 403 | 409 | 429; readonly body: Record<string, unknown> };

/** A per-batch read memo for payee resolution (every act of a batch resolves the same wallets). */
export function memoizedSettlementDb(db: Firestore): SettlementDb {
  return memoizedReadDb(db, () => true) as unknown as SettlementDb;
}

/**
 * The registry collections an act's PRICING only reads and nothing in a batch's pricing writes:
 * who the actor is (wallets, agent wallets, forge installs, proven and retired addresses), its
 * beneficiary relationship and the identity act that relationship is pinned to, and the
 * jurisdiction table. Every act of one batch reads the same documents, so a batch reads each
 * once — a snapshot of the registry at the batch's acceptance, the same for every act in it.
 * Never a mint-once claim, an act key, a counter, or anything a transaction guards: those are not
 * in this set and are always read live.
 */
export const BATCH_INVARIANT_READ_COLLECTIONS: ReadonlySet<string> = new Set([
  'wallets',
  'agent_wallets',
  'service_installs',
  'proven_addresses',
  'human_proven_addresses',
  'solana_proven_addresses', // follow-up: the Solana proof registry (read by the signer identity set)
  'agent_wallet_address_retirements_v1',
  'agent_beneficiary_relationships_v1',
  'identity_acts_v1',
  'identity_pes_legacy_v1',
  'jurisdiction_policy',
  'wallet_jurisdiction_sessions_v1',
  'jurisdiction_screening_v1',
  'meter_occurrence_carry_v1',
]);

/** The per-batch pricing read memo: memoizes non-transactional reads of the invariant registry. */
export function batchPricingReadDb(db: Firestore): Firestore {
  const reads = memoizedReadDb(db, (name) => BATCH_INVARIANT_READ_COLLECTIONS.has(name));
  memoizeMonetaryActivationForBatch(reads);
  return reads;
}

/**
 * A Firestore whose NON-transactional point reads (`collection(c).doc(id).get()`) and simple
 * queries (`collection(c).where(…)[.limit(n)].get()`) on collections `memoize` selects are read once
 * and shared. Everything else — other collections, transactions, writes, ordered or projected
 * queries — passes through untouched.
 */
export function memoizedReadDb(db: Firestore, memoize: (collection: string) => boolean): Firestore {
  const memo = new Map<string, Promise<unknown>>();
  const converters = new WeakMap<object, number>();
  let nextConverter = 1;
  const wrapQuery = (path: string, q: FirebaseFirestore.Query): FirebaseFirestore.Query => new Proxy(q, {
    get(target, prop, receiver) {
      if (prop === 'where') {
        return (field: string, op: FirebaseFirestore.WhereFilterOp, value: unknown) =>
          wrapQuery(`${path}|w:${field}${op}${JSON.stringify(value)}`, target.where(field, op, value));
      }
      if (prop === 'limit') {
        return (n: number) => wrapQuery(`${path}|l:${n}`, target.limit(n));
      }
      if (prop === 'get') {
        return () => {
          if (!memo.has(path)) memo.set(path, target.get());
          return memo.get(path);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const wrapCollection = (name: string, col = db.collection(name), cacheName = name): FirebaseFirestore.CollectionReference => {
    if (!memoize(name)) return col;
    return new Proxy(col, {
      get(target, prop, receiver) {
        if (prop === 'withConverter') {
          return (converter: FirebaseFirestore.FirestoreDataConverter<FirebaseFirestore.DocumentData> | null) => {
            if (converter === null) return wrapCollection(name, target.withConverter(null), name);
            let id = converters.get(converter);
            if (id === undefined) { id = nextConverter++; converters.set(converter, id); }
            return wrapCollection(name, target.withConverter(converter), `${name}|converter:${id}`);
          };
        }
        if (prop === 'where') {
          return (field: string, op: FirebaseFirestore.WhereFilterOp, value: unknown) =>
            wrapQuery(`${cacheName}|w:${field}${op}${JSON.stringify(value)}`, target.where(field, op, value));
        }
        if (prop === 'doc') {
          return (id: string) => {
            const ref = target.doc(id);
            return new Proxy(ref, {
              get(t, p, r) {
                if (p === 'get') {
                  return () => {
                    const key = `${cacheName}/${id}`;
                    if (!memo.has(key)) memo.set(key, t.get());
                    return memo.get(key);
                  };
                }
                return Reflect.get(t, p, r);
              },
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  };
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'collection') return (name: string) => wrapCollection(name);
      return Reflect.get(target, prop, receiver);
    },
  });
}

/** The id every registered device carries (`deterministicDeviceRegistrationIds`). */
const REGISTERED_DEVICE_ID = /^dev_[0-9a-f]{64}$/;

export async function ingestMeterBatch(db: Firestore, lane: MeterLane, raw: unknown,
  nowMs: number = Date.now()): Promise<MeterIngestResult> {
  // Mapping can stage lineage, approval and queue hooks. Do it once, then only re-price on CAS
  // conflict; every attempt gets new counters, first-sightings and origin-edge state.
  const mappings = new Map<string, Promise<LaneActMapping>>();
  const mappedLane: MeterLane = { ...lane, mapAct: (act, id) => {
    if (!mappings.has(id)) mappings.set(id, lane.mapAct(act, id));
    return mappings.get(id)!;
  } };
  return repriceTakeoverRace(() => retryNoveltyConflict(() => ingestMeterBatchAttempt(db, mappedLane, raw, nowMs)));
}

async function ingestMeterBatchAttempt(
  db: Firestore,
  lane: MeterLane,
  raw: unknown,
  nowMs: number = Date.now(),
): Promise<MeterIngestResult> {
  const shape = validateBatchShape(raw);
  if (!shape.ok) {
    return { status: 400, body: { error: 'batch_invalid', code: shape.error, ...(shape.index !== undefined ? { act_index: shape.index } : {}) } };
  }
  const batch = shape.batch;
  if (batch.device_id !== lane.deviceId) {
    return { status: 403, body: { error: 'batch_device_mismatch', message: 'A batch may only be submitted by the device that built it.' } };
  }
  const batchHash = batchHashOf(batch);

  const tipSnap = await db.collection(METER_DEVICE_TIPS_COLLECTION).doc(batch.device_id).get();
  const tip = tipSnap.exists ? (tipSnap.data() as MeterDeviceTip) : null;
  if (lane.ownerBoundChain === true && tip !== null && tip.actor_id !== lane.actorId) {
    return { status: 403, body: { error: 'batch_device_not_owned', message: 'This device chain belongs to another wallet.' } };
  }
  // Opening a chain under a registered device's id: that id is derived at device registration and
  // belongs to the device registered under it. A lane whose device id is only a label its caller
  // chose may open such a chain only when that device is registered to the caller — never ahead of
  // the registration, and never for a device registered to anyone else.
  if (lane.ownerBoundChain === true && tip === null && REGISTERED_DEVICE_ID.test(batch.device_id)) {
    const registered = await db.collection('devices').doc(batch.device_id).get();
    const device = registered.exists ? (registered.data() ?? {}) : null;
    if (device === null || device.owner_type !== 'human' || device.owner_user_id !== lane.actorId) {
      return { status: 403, body: { error: 'batch_device_not_owned', message: 'This device chain belongs to the device registered under its id.' } };
    }
  }
  if (tip !== null && tip.batch_hash === batchHash) {
    return { status: 200, body: tip.receipt }; // the same batch, re-sent: the same answer
  }
  const expectedSeq = (tip?.seq ?? 0) + 1;
  const expectedPrev = tip?.batch_hash ?? METER_GENESIS_PREV_HASH;
  if (batch.seq !== expectedSeq || batch.prev_batch_hash !== expectedPrev) {
    return {
      status: 409,
      body: {
        error: batch.seq <= (tip?.seq ?? 0) ? 'batch_replay' : 'batch_chain_broken',
        expected_seq: expectedSeq,
        expected_prev_batch_hash: expectedPrev,
        last_pe_hash: tip?.last_pe_hash ?? METER_GENESIS_PREV_HASH,
      },
    };
  }
  const chain = verifyActChain(tip?.last_pe_hash ?? METER_GENESIS_PREV_HASH, batch.acts);
  if (!chain.ok) {
    return {
      status: 409,
      body: { error: 'act_chain_broken', act_index: chain.index, last_pe_hash: tip?.last_pe_hash ?? METER_GENESIS_PREV_HASH },
    };
  }
  // Clients send daily and before a presentation or on-demand payout. A device may land at most one batch per interval, unless it is draining a
  // backlog (its previous batch was full).
  if (tip !== null && nowMs - tip.accepted_at_ms < METER_MIN_BATCH_INTERVAL_MS
    && tip.receipt.acts.length < MAX_ACTS_PER_BATCH) {
    return {
      status: 429,
      body: { error: 'batch_too_soon', retry_after_ms: METER_MIN_BATCH_INTERVAL_MS - (nowMs - tip.accepted_at_ms) },
    };
  }

  const readDb = batchPricingReadDb(db);
  const payeeDb = memoizedSettlementDb(readDb);
  const commitIds: string[] = [];
  for (const act of batch.acts) {
    const mapping = await lane.mapAct(act, meterRelayPeId(act.pe_hash));
    if (mapping.ok && mapping.params.commitSha) commitIds.push(mintOnceClaimDocId('commit', mapping.params.userId, mapping.params.commitSha));
  }
  await primeBatchCommitClaims(readDb, commitIds.filter((id, i) => commitIds.indexOf(id) === i && commitIds.lastIndexOf(id) === i));
  const batchEdges = newBatchOriginEdges();
  const batchSightings = new Set<string>();
  const pricingCounters = new BatchPricingCounters(true, [...new Set(batch.acts.map(act => act.action_type))]);
  const occurrences = new BatchOccurrences(readDb);
  bindBatchOccurrences(readDb, occurrences);
  pricingCounters.addHook(occurrences);
  const acts: ({ kind: 'priced'; outcome: MeterActOutcome } | { kind: 'refused'; reason: string })[] = [];
  const modelUsageActs: MeterModelUsageAct[] = [];
  for (const act of batch.acts) {
    if (act.timestamp > nowMs + METER_MAX_FUTURE_SKEW_MS) {
      acts.push({ kind: 'refused', reason: 'timestamp_in_future' });
      continue;
    }
    const relayPeId = meterRelayPeId(act.pe_hash);
    const mapping = await lane.mapAct(act, relayPeId);
    if (!mapping.ok) {
      acts.push({ kind: 'refused', reason: mapping.reason });
      continue;
    }
    let captured: MeterActOutcome | null = null;
    const tooOld = nowMs - act.timestamp > METER_MINT_WINDOW_MS;
    // Shutdown coverage: an act received at or after the accrual end line is counted, never minted.
    const recordOnlyReason = accrualEndedAt(nowMs)
      ? ACCRUAL_ENDED_REASON
      : tooOld ? 'meter_act_older_than_30_days' : null;
    // One machine, one model-response lane: an act that overlaps the device's other lane in time
    // records and never mints. An act that cannot mint anyway moves no boundary. A fence that cannot
    // be read decides nothing: the batch is refused for an unchanged resend (the device keeps it), so
    // a passing error never seals a legitimate act, and the fence gives each act the same answer
    // when the batch comes back.
    let deviceLaneOverlap = false;
    if (mapping.laneFence && recordOnlyReason === null) {
      try {
        deviceLaneOverlap = await checkDeviceLaneFence(db, { ...mapping.laneFence, atMs: act.timestamp });
      } catch {
        return { status: 409, body: { error: 'batch_retry', detail: 'device_lane_fence_unavailable',
          message: 'This batch is waiting on verifiable pricing state; retain it and resend unchanged.' } };
      }
    }
    await recordPEAccrual({
      ...mapping.params,
      ...(deviceLaneOverlap ? { deviceLaneOverlap: true } : {}),
      peId: relayPeId,
      peHash: act.pe_hash,
      timestamp: act.timestamp,
      ...(recordOnlyReason !== null ? { meterRecordOnly: recordOnlyReason } : {}),
      accrualReceivedAtMs: nowMs,
      meter: {
        batchHash,
        deviceId: batch.device_id,
        clientPeId: act.pe_id,
        peHash: act.pe_hash,
        prevHash: act.prev_hash,
        occurrenceAtMs: act.timestamp,
        payeeDb,
        readDb,
        batchEdges,
        // The tip check above proved this batch new: none of its acts has a key yet.
        freshBatch: true,
        singleLane: lane.singleLaneCut === true && isSingleLaneActType(act.action_type),
        batchSightings,
        pricingCounters,
        occurrences,
        sink: (outcome) => { captured = outcome; },
        // Private acts carry ciphertext on the wire. For a human close use only the
        // opened identifier and the actor and counterparty bound by the mobile mapper.
        facts: actFactsOf(mapping.mobilePromiseId
          ? { ...act, pricing: { promise_id: mapping.mobilePromiseId } }
          : act, {
          actorId: mapping.params.userId,
          walletId: mapping.walletId ?? null,
          counterpartyAddress: mapping.params.counterpartyAddress ?? null,
          actorAddress: mapping.params.walletAddress ?? null,
        }),
      },
    });
    if (captured === null) throw new Error(`meter_act_unsealed:${act.pe_id}`);
    if (mapping.modelUsage) modelUsageActs.push({ pe_id: act.pe_id, ts: act.timestamp, action_type: act.action_type, ...mapping.modelUsage });
    const outcome: MeterActOutcome = captured;
    if (lane.singleLaneCut === true && isSingleLaneActType(act.action_type) && outcome.heldReason !== null) {
      // The owner retains the complete retry source. Do not acknowledge it into a relay archive.
      return { status: 409, body: { error: 'batch_retry', detail: outcome.heldReason,
        message: 'This batch is waiting on verifiable pricing state; retain it and resend unchanged.' } };
    }
    acts.push({
      kind: 'priced',
      outcome: {
        ...outcome,
        ...(recordOnlyReason !== null ? { receiptReason: recordOnlyReason } : {}),
        ...(mapping.note ? { receiptNote: mapping.note } : {}),
      },
    });
  }

  if (batch.sealed && batch.sealed.length > 0) {
    await stageSealedCopies(db, {
      batchHash,
      deviceId: batch.device_id,
      actorId: lane.actorId,
      sealed: batch.sealed,
      resolveRecipient: (to) => lane.resolveSealedRecipient(to),
      agentTransit: lane.agentTransit ? 'initial' : undefined,
      personalObserver: lane.personalObserver,
      requireLiveHuman: lane.requireLiveMailboxRecipient,
      linkedAgentWalletId: lane.linkedAgentWalletId,
      nowMs,
    });
  }

  try {
    const transitRecipients: Record<string, string> = {};
    for (const role of new Set((batch.sealed ?? []).map(s => s.to))) {
      const recipient = lane.resolveSealedRecipient(role);
      if (recipient !== null) transitRecipients[role] = recipient;
    }
    const receipt = await commitMeterBatch(db, {
      transitRecipients,
      pricingReadDb: readDb,
      batch,
      batchHash,
      actorId: lane.actorId,
      expectedTip: tip,
      acceptedAtMs: nowMs,
      acts,
      extraWrites: lane.extraWrites(),
      txnHooks: lane.txnHooks?.() ?? [],
      ...(modelUsageActs.length ? { modelUsageActs } : {}),
    });
    return { status: 201, body: receipt };
  } catch (error) {
    if (isSparseClaimCollision(readDb, error) || isNoveltyCounterCreateCollision(error)) throw new NoveltyCounterConflictError();
    if (error instanceof MeterTipConflictError) {
      return { status: 409, body: { error: 'batch_concurrent', message: 'Another batch from this device landed first; re-send.' } };
    }
    if (error instanceof MeterPreconditionChangedError) {
      return { status: 409, body: { error: 'batch_retry', detail: error.detail, message: 'State an act depended on changed while pricing; re-send the same batch.' } };
    }
    throw error;
  }
}
