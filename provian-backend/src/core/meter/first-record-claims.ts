import type { Firestore } from 'firebase-admin/firestore';
import { privateRetentionCollection } from '../provenance/private-retention';
import { lookupFieldIndexed, readPrivateEqualityPage } from '../provenance/private-store';
import { CLAIM_LEDGER_COLLECTION, claimKeyOf, isClaimHeld } from '../pvt/settlement/durable-settlement-store';
import type { MeterActKeyDoc } from './meter-act-key';
import { actBaseClaimKeyOf, buildPayoutClaim, isMeterClaimKey, pendingClaimIntact } from './meter-claims';
import { PENDING_INDEX_COVERAGE } from './pending-claim-index';
import { isDemotionHeld } from './meter-demotion-hold';
import { METER_ACT_KEYS_COLLECTION, METER_PENDING_CLAIMS_COLLECTION, relayDeviceId, type MeterPendingClaim } from './meter-store';

const TYPES = ['wallet_created', 'agent_wallet_created'];

export function isFirstRecord(type: string): boolean {
  return TYPES.includes(type);
}

/** The marker is only a routing hint. Both registrations seal one relay act with
 * one paying leg. Bind that leg back to the intact base claim before scoping
 * either the inlet or the ledger. Never include top-ups or a mixed payout. */
function matches(key: MeterActKeyDoc, claim: MeterPendingClaim): boolean {
  const leg = key.legs?.[0];
  return isFirstRecord(key.action_type) && key.device_id === relayDeviceId(key.actor_id)
    && key.row.mint_status === 'eligible' && key.held_reason === null
    && (key.unit === 'batch' || key.unit === 'act') && key.unit === claim.unit
    && !!leg && key.legs?.length === 1 && leg.leg === 'sole' && claim.leg === leg.leg
    && leg.contributor === claim.contributor && leg.beneficiary_class === claim.beneficiary_class
    && key.batch_hash === claim.batch_hash && key.actor_id === claim.actor_id && key.device_id === claim.device_id
    && key.row.record_points_atomic === leg.points_atomic && /^\d+$/.test(leg.points_atomic) && BigInt(leg.points_atomic) > 0n
    && claim.record_points_atomic === leg.points_atomic && claim.acts.length === 1
    && claim.acts[0].points_atomic === leg.points_atomic && claim.acts[0].relay_pe_id === key.relay_pe_id
    && actBaseClaimKeyOf(key, leg) === claim.claim_key && pendingClaimIntact(claim);
}

// Never include exceptions from private records in scheduler logs.
function alarm(step: 'repair scan' | 'carry' | 'chain writeback' | 'seal check'): void {
  console.error(`[pvt9-settlement-run] SCHEDULED ALARM first record ${step} failed`);
}

/** Bound cutover work even with a long history of paid registrations. Advance
 * each physical cursor only after marking its page. A concurrent or restarted
 * worker can repeat a page but can never skip one. After cutover keep circling
 * both action indexes in small pages to pick up writers on an older revision,
 * including inserts behind the cursor. Current writers mark the member at seal. */
async function carryFirstRecords(db: Firestore): Promise<void> {
  const coverage = db.collection(PENDING_INDEX_COVERAGE).doc('first_records');
  const prior = (await coverage.get()).data();
  const repair = prior?.complete === true;
  const cursors: Record<string, string | null> = {};
  for (const type of TYPES) {
    if (!repair && prior?.[type] === null) { cursors[type] = null; continue; }
    const page = await readPrivateEqualityPage(db, METER_ACT_KEYS_COLLECTION,
      { action_type: type }, prior?.[type] ?? null, repair ? 2 : 25, () => alarm('carry'))
      .catch(() => { alarm('repair scan'); return null; });
    if (!page) {
      // Leave an unread index at its prior cursor. Only a successful
      // end-of-page may write null and finish that part of cutover.
      if (prior?.[type] !== undefined) cursors[type] = prior[type];
      continue;
    }
    for (const { id, data } of page.rows) {
      try {
        if (data.unit !== 'batch' && data.unit !== 'act') continue;
        if (data.pending_retention_v1 === true && data.expire_at != null) continue;
        // A packed pointer omits the priced row and legs. Expand through the store.
        const key = (data._meter_key_page === undefined ? data :
          (await privateRetentionCollection(db, METER_ACT_KEYS_COLLECTION).doc(id).get()).data()) as MeterActKeyDoc | undefined;
        if (!key || key.row.mint_status !== 'eligible' || !key.legs?.length) continue;
        const member = actBaseClaimKeyOf(key, key.legs[0]);
        if (!member) continue;
        const ref = db.collection(METER_PENDING_CLAIMS_COLLECTION).doc(member);
        await db.runTransaction(async tx => {
          const claim = (await tx.get(ref)).data() as MeterPendingClaim | undefined;
          if (!claim || claim.first_record_waiting !== undefined || !matches(key, claim)
            || (claim.state !== 'pending' && claim.state !== 'aggregated')) return;
          tx.update(ref, { first_record_waiting: true });
        });
      } catch {
        alarm('carry');
      }
    }
    cursors[type] = page.next;
  }
  const complete = repair || TYPES.every(type => cursors[type] === null);
  if (prior?.complete !== complete || TYPES.some(type => prior?.[type] !== cursors[type])) {
    await coverage.set({ ...cursors, complete });
  }
}

export interface FirstRecordScope {
  readonly inletKeys: readonly string[];
  /** Payout key to kernel claim id. Both must match, including after a crash. */
  readonly payouts: ReadonlyMap<string, string>;
  readonly oldestMs: number;
}

/** Write only on a hold transition. A stale sweep must not recreate a paid
 * member, overwrite a newer transition or change the committed claim. */
async function noteAvailability(db: Firestore, claim: MeterPendingClaim, since: number | null): Promise<void> {
  if (claim.first_record_payable_since_ms === since) return;
  const ref = db.collection(METER_PENDING_CLAIMS_COLLECTION).doc(claim.claim_key);
  await db.runTransaction(async tx => {
    const member = (await tx.get(ref)).data();
    if (member?.first_record_waiting === true && member.integrity_sha256 === claim.integrity_sha256
      && member.first_record_payable_since_ms === claim.first_record_payable_since_ms) {
      tx.update(ref, { first_record_payable_since_ms: since });
    }
  });
}

async function repairChainWriteback(
  db: Firestore, row: FirebaseFirestore.DocumentData, payout: MeterPendingClaim,
): Promise<void> {
  // Bind both the ledger evidence and the stored member list to the
  // singleton derived from the seal. Never reconstruct a mixed payout.
  if (row.pe_id !== payout.claim_key || row.claim_key !== claimKeyOf(payout.claim_key, 'sole')
    || row.claim_id !== payout.claim_id || row.leg !== 'sole' || row.lane !== 'standard'
    || !Number.isSafeInteger(row.settled_at) || row.chain_settlement_evidence?.recorded_at_ms !== row.settled_at
    || !Number.isSafeInteger(row.chain_settlement_evidence.safe_block)) return;
  const stored = (await db.collection(METER_PENDING_CLAIMS_COLLECTION).doc(payout.claim_key).get()).data() as MeterPendingClaim | undefined;
  if (!stored || stored.integrity_sha256 !== payout.integrity_sha256 || !pendingClaimIntact(stored)) return;
  const { settleMeterClaims } = await import('./meter-settlement');
  await settleMeterClaims(db, {
    claimKeys: [payout.claim_key], batchId: '', txHash: null, nowMs: row.settled_at, via: 'pvt9_chain_evidence',
  });
}

export async function waitingFirstRecords(
  db: Firestore, nowMs: number, payeeHold?: (address: string) => Promise<string | null>,
): Promise<FirstRecordScope> {
  if (!lookupFieldIndexed(METER_PENDING_CLAIMS_COLLECTION, 'first_record_waiting')
    || !lookupFieldIndexed(METER_ACT_KEYS_COLLECTION, 'action_type')) throw new Error('first_record_index_missing');
  // Marked claims remain payable even if coverage storage is unavailable.
  await carryFirstRecords(db).catch(() => alarm('repair scan'));
  const claims = db.collection(METER_PENDING_CLAIMS_COLLECTION);
  const waiting = await claims.where('first_record_waiting', '==', true).get();
  const inletKeys: string[] = [];
  const payouts = new Map<string, string>();
  let oldestMs = Infinity;
  for (const doc of waiting.docs) {
    const claim = doc.data() as MeterPendingClaim;
    if ((claim.state !== 'pending' && claim.state !== 'aggregated') || claim.ready_at_ms > nowMs) continue;
    if (claim.claim_key !== doc.id || !pendingClaimIntact(claim) || claim.acts.length !== 1) {
      console.error('[pvt9-settlement-run] SCHEDULED ALARM invalid first record member');
      continue;
    }
    if (isDemotionHeld(doc.data(), nowMs)) {
      await noteAvailability(db, claim, null);
      continue;
    }
    // Check the actual ledger owner before diagnosing a mixed payout. It
    // can differ from the singleton we would build for this member today.
    const owner = claim.state === 'aggregated' ? claim.payout_key : undefined;
    const row = owner?.startsWith('mp_') && isMeterClaimKey(owner)
      ? (await db.collection(CLAIM_LEDGER_COLLECTION).doc(claimKeyOf(owner, 'sole')).get()).data()
      : undefined;
    if (row && (row.bug_demoted_at_ms != null || isClaimHeld(row, nowMs))) continue;
    const payout = buildPayoutClaim({
      leg: 'sole', contributor: claim.contributor, beneficiary_class: claim.beneficiary_class,
      created_at_ms: nowMs,
      members: [{ claim_key: doc.id, claim_id: claim.claim_id, points_atomic: claim.record_points_atomic }],
    });
    // A settled row never wakes the signer. Reconciliation owns batch
    // repairs and reorgs. Chain evidence has no owning batch to retry it.
    if (row?.settled === true && (row.settled_via !== 'chain_evidence' || owner !== payout.claim_key)) continue;
    try {
      const key = (await privateRetentionCollection(db, METER_ACT_KEYS_COLLECTION)
        .doc(claim.acts[0].relay_pe_id).get()).data() as MeterActKeyDoc | undefined;
      if (row?.settled === true) {
        if (key && matches(key, claim)) await repairChainWriteback(db, row, payout);
        continue;
      }
      if (!key || !matches(key, claim)) {
        console.error('[pvt9-settlement-run] SCHEDULED ALARM first record seal mismatch');
        continue;
      }
    } catch {
      alarm(row?.settled === true ? 'chain writeback' : 'seal check');
      continue;
    }
    // Probe only live candidates. The runtime independently rechecks
    // issuance under the signer lease before allowing any settlement.
    let since = claim.first_record_payable_since_ms;
    if (payeeHold) {
      let hold: string | null;
      try {
        hold = await payeeHold(claim.contributor);
      } catch {
        console.error('[pvt9-settlement-run] SCHEDULED ALARM first record issuance check failed');
        continue;
      }
      if (hold !== null) {
        await noteAvailability(db, claim, null);
        continue;
      }
      if (since === null) {
        since = nowMs;
        await noteAvailability(db, claim, since);
      }
    }
    if (claim.state === 'aggregated' && claim.payout_key !== payout.claim_key) {
      // An earlier inlet already owns this member under a different kernel id.
      // Repacking it would defeat mint-once if that payout was broadcast.
      console.error('[pvt9-settlement-run] SCHEDULED ALARM first record in pre-existing mixed payout');
      continue;
    }
    oldestMs = Math.min(oldestMs, Math.max(claim.created_at_ms, claim.ready_at_ms,
      row?.hold?.retry_at_ms ?? 0, since ?? 0));
    inletKeys.push(claim.state === 'pending' ? doc.id : payout.claim_key);
    payouts.set(payout.claim_key, payout.claim_id);
  }
  return { inletKeys, payouts, oldestMs };
}
