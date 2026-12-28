import type { Firestore } from 'firebase-admin/firestore';
import { METER_DEVICE_TIPS_COLLECTION } from './meter-store';
import { PAYEE_SETTLEMENT_CLOCK_COLLECTION } from '../pvt/settlement/payee-settlement-interval';

function past(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= Date.now() ? value : null;
}

// Private display only. Read one tip per active registration on the bounded
// owner page. Do not expose a receipt, a device key or any other actor's tip.
export async function deviceProgress(db: Firestore, deviceId: string, actor: string) {
  const unknown = { witnessed_acts: null, last_batch_at_ms: null };
  if (!actor || !deviceId || deviceId.includes('/')) return unknown;
  try {
    const tip = (await db.collection(METER_DEVICE_TIPS_COLLECTION).doc(deviceId).get()).data();
    if (!tip || tip.device_id !== deviceId || tip.actor_id !== actor) return unknown;
    const count = tip.witnessed_acts;
    return {
      witnessed_acts: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null,
      last_batch_at_ms: past(tip.accepted_at_ms),
    };
  } catch { return unknown; }
}

// Use the verified wallet binding behind the authenticated user. The clock
// records standard settlement only. A missing clock gives no settlement date.
export async function lastStandardSettlement(db: Firestore, userId: string): Promise<number | null> {
  try {
    const address = (await db.collection('users').doc(userId).get()).data()?.wallet_address;
    if (typeof address !== 'string' || !/^0x[0-9a-f]{40}$/i.test(address)) return null;
    const payee = address.toLowerCase();
    const clock = (await db.collection(PAYEE_SETTLEMENT_CLOCK_COLLECTION).doc(payee).get()).data();
    return clock?.payee === payee ? past(clock?.last_settled_at_ms) : null;
  } catch { return null; }
}
