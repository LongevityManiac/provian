import { deviceProgress } from '../meter/wallet-progress';
import type { Firestore } from 'firebase-admin/firestore';
import { lastReportedWorkAt, linkedAgentCaptureFields, MAX_DEVICES_PER_WALLET, pickLinkedAgentDevice } from '../../routes/devices';
import { readPrivateEqualityPage } from '../provenance/private-store';

/** Use the existing registration limit to read every eligible device in one indexed page. */
export async function readLinkedDeviceCapture(
  db: Firestore,
  walletId: string,
  nowMs: number = Date.now(),
  agentId?: string,
) {
  const { rows, next } = await readPrivateEqualityPage(db, 'devices', {
    owner_wallet_id: walletId,
    owner_type: 'agent',
    status: 'active',
  }, null, MAX_DEVICES_PER_WALLET + 1);
  if (next !== null) throw new Error('Agent wallet exceeds its active device registration limit');

  // The former logical query broke an equal ranking key by device ID.
  rows.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
  const selected = pickLinkedAgentDevice(rows.map(row => row.data), nowMs);
  if (!selected) return null;
  const row = rows.find(r => r.data === selected);
  const progress = agentId && row && row.id === selected.device_id && selected.owner_wallet_id === walletId
    ? await deviceProgress(db, row.id, agentId) : undefined;
  return { ...linkedAgentCaptureFields(selected.capture_health ?? {}, selected.last_pe_at), ...progress,
    last_work_at_ms: lastReportedWorkAt(selected.capture_health ?? {}) };
}
