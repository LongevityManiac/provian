import type { Firestore } from 'firebase-admin/firestore';
import { aggregateBatchClaims } from '../../meter/meter-claims';
import { METER_ACT_KEYS_COLLECTION, METER_PENDING_CLAIMS_COLLECTION } from '../../meter/meter-store';

export async function seedFirstRecord(db: Firestore, n: number, type = 'wallet_created', options: {
  marked?: boolean; points?: string; status?: string; timestamp?: number;
} = {}) {
  const actor = 'actor_' + n;
  const id = 'pe_birth_' + n;
  const timestamp = options.timestamp ?? 40_000;
  const payee = '0x' + n.toString(16).padStart(40, '0');
  const leg = { leg: 'sole' as const, contributor: payee, beneficiary_class: type === 'agent_wallet_created' ? 2 : 1,
    bps: 10_000, points_atomic: options.points ?? '20000000000000000000' };
  const identity = { batch_hash: n.toString(16).padStart(64, '0'), device_id: 'relay:' + actor, actor_id: actor };
  const [claim] = aggregateBatchClaims({ ...identity, created_at_ms: timestamp, acts: [{ relay_pe_id: id, legs: [leg] }] });
  const batch = db.batch();
  batch.create(db.collection(METER_ACT_KEYS_COLLECTION).doc(id), {
    ...identity, schema: 'provian.meter-act-key.v1', relay_pe_id: id, client_pe_id: id, pe_hash: identity.batch_hash,
    prev_hash: 'genesis', action_type: type, timestamp, created_at_ms: timestamp, side: {}, held_reason: null,
    row: { peId: id, userId: actor, actionType: type, mint_status: options.status ?? 'eligible', record_points_atomic: leg.points_atomic },
    legs: [leg], unit: 'batch',
  });
  if (claim) batch.create(db.collection(METER_PENDING_CLAIMS_COLLECTION).doc(claim.claim_key),
    { ...claim, ...(options.marked === false ? {} : { first_record_waiting: true }) });
  await batch.commit();
  return { claim, payee, id };
}
