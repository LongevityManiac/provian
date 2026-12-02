/**
 * One machine, one model-response lane.
 *
 * On an agent's own machine the process lane (each command the agent's launcher runs) and the
 * session-file lane (each tool-calling model response its program saves) are two views of the
 * same work. The daemon decides which one mints through a claim file on the machine, which moves
 * once from the process lane to the session files at a cut: every minted command started at or
 * before the cut, and every minted response ended after it. The claim file lives on the machine,
 * so the relay holds the same rule for every device itself: a command mints only if it started
 * before every session-file response the device has metered ended, and a response mints only if
 * it ended after every command the device has metered started. The later-arriving side of any
 * overlap records and never mints (`device_lane_overlap_record_only`), whichever lane it is from.
 *
 * Times are the acts' own sealed timestamps (a command's start, a response's end). The check and
 * the update happen in one transaction per act, so two acts of one device can never both pass
 * against a stale view. A device with acts from only one lane never meets the fence.
 */

import type { Firestore } from 'firebase-admin/firestore';
import { DAEMON_TOOL_ORCHESTRATION_LANES } from '../provenance/device-observation-types';

export const DEVICE_LANE_FENCES_COLLECTION = 'device_lane_fences_v1';

/** The two lanes the fence keeps apart, by the `metadata.tool` each daemon lane stamps. */
const PROCESS_LANE_TOOL = DAEMON_TOOL_ORCHESTRATION_LANES.process;
const SESSION_FILE_LANE_TOOL = DAEMON_TOOL_ORCHESTRATION_LANES.transcript;

export type FencedLane = 'process' | 'session_files';

export function fencedLaneOf(actionType: string, tool: unknown): FencedLane | null {
  if (actionType !== 'agent_tool_orchestration') return null;
  if (tool === PROCESS_LANE_TOOL) return 'process';
  if (tool === SESSION_FILE_LANE_TOOL) return 'session_files';
  return null;
}

interface FenceDoc {
  /** The latest start of a command the device has metered. */
  readonly last_process_at_ms?: number;
  /** The earliest end of a session-file response the device has metered. */
  readonly first_session_at_ms?: number;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Check one act against its device's other lane and record it. Returns true when the act
 * overlaps (it must record without minting). Throws when the fence cannot be read or written;
 * the caller treats that as an overlap (unknown = block).
 */
export async function checkDeviceLaneFence(
  db: Firestore,
  input: { readonly deviceId: string; readonly lane: FencedLane; readonly atMs: number },
): Promise<boolean> {
  if (!Number.isFinite(input.atMs)) return true;
  const ref = db.collection(DEVICE_LANE_FENCES_COLLECTION).doc(input.deviceId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = (snap.exists ? snap.data() : {}) as FenceDoc;
    const lastProcess = finite(data.last_process_at_ms);
    const firstSession = finite(data.first_session_at_ms);
    if (input.lane === 'process') {
      const overlaps = firstSession !== null && input.atMs >= firstSession;
      // An overlapping act moves neither boundary: it is not work this lane holds.
      if (!overlaps && (lastProcess === null || input.atMs > lastProcess)) {
        tx.set(ref, { last_process_at_ms: input.atMs, updated_at_ms: Date.now() }, { merge: true });
      }
      return overlaps;
    }
    const overlaps = lastProcess !== null && input.atMs <= lastProcess;
    if (!overlaps && (firstSession === null || input.atMs < firstSession)) {
      tx.set(ref, { first_session_at_ms: input.atMs, updated_at_ms: Date.now() }, { merge: true });
    }
    return overlaps;
  });
}
