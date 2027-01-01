import { scriptDb } from './lib/script-db';
import { repairBatchPending } from '../src/core/meter/batch-economics';
import { repairRetainedPending } from '../src/core/meter/meter-settlement';
import { METER_BATCHES_COLLECTION, METER_PENDING_CLAIMS_COLLECTION, type MeterPendingClaim } from '../src/core/meter/meter-store';
import { visitQueryDocuments } from '../src/core/provenance/private-store';

async function main(): Promise<void> {
  const db = scriptDb(), apply = process.argv.includes('--apply');
  let scanned = 0, batches = 0, retained = 0;
  await visitQueryDocuments(db.collection(METER_BATCHES_COLLECTION).where('per_batch_pricing', '==', true)
    .where('economic_settled', '==', false), async doc => {
    scanned++;
    if (await repairBatchPending(db, doc.id, apply)) batches++;
  });
  await visitQueryDocuments(db.collection(METER_PENDING_CLAIMS_COLLECTION).where('state', '==', 'settled'), async doc => {
    const claim = doc.data() as MeterPendingClaim;
    if (claim.unit === 'payout' || claim.unit === 'topup' || claim.leg === 'sole') return;
    retained += await repairRetainedPending(db, claim.acts.map(a => ({ id: a.relay_pe_id, batch: claim.batch_hash })), apply);
  });
  console.log(JSON.stringify({ apply, scanned, batches, retained }));
}
main().catch(() => { console.error('Pending repair failed'); process.exitCode = 1; });
