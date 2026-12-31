/**
 * OWNER HALT — an agent's owner stops it at gates, and starts it again.
 *
 * The owner signs one short text with their own wallet (EIP-191). That signature is the whole
 * authorization, so the web app, the CLI, the SDK and any other app send the same request, and an
 * agent's own credentials can never halt it or lift its halt. The signer must be the person the
 * agent is linked to now. An agent with no linked person has no owner who can halt it, and Provian
 * has no route of its own that halts one.
 *
 * A halt acts at gates only. The relay issues the agent no presentation for a gate and its verify
 * route refuses one, and the standing feed tells every gate to refuse the agent and end its
 * sessions. Recording, earning, spending and speaking in the Commons never read this state.
 *
 * Replay: the signed time must be newer than the last signed change for the agent and within five
 * minutes of now, so an old signature can never undo a later change.
 */
import { ethers } from 'ethers';
import type { DocumentSnapshot, Firestore, Transaction } from 'firebase-admin/firestore';
import { stageStandingFeedEvent } from '../standing-feed/events';

export const AGENT_OWNER_HALTS_COLLECTION = 'agent_owner_halts_v1';
export const OWNER_HALT_FRESHNESS_MS = 5 * 60 * 1000;
export const PRESENTER_HALTED = 'presenter_halted';

export type OwnerHaltAction = 'halt' | 'lift';

export interface OwnerHaltDocument {
  readonly schema: 'agent-owner-halt/v1';
  readonly wallet_id: string;
  readonly halted: boolean;
  /** Rises with every change; part of each feed event's id, so no event is ever staged twice. */
  readonly generation: number;
  /** The time the owner signed for the last accepted request. */
  readonly signed_at_ms: number;
  /** The last feed event's time. Strictly rising, so the feed always orders a lift after its halt. */
  readonly event_at_ms: number;
  /** The key epoch whose handle the feed carries as halted. */
  readonly epoch: number;
}

export class OwnerHaltError extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(reason);
    this.name = 'OwnerHaltError';
  }
}

/** The exact text the owner signs. */
export function ownerHaltSigningText(input: { readonly action: OwnerHaltAction; readonly agentWalletId: string; readonly signedAtMs: number }): string {
  return [
    input.action === 'halt' ? 'Halt my agent at every gate' : 'Lift the halt on my agent',
    `Agent: ${input.agentWalletId}`,
    `Time: ${new Date(input.signedAtMs).toISOString()}`,
    'Provian',
  ].join('\n');
}

const refOf = (db: Firestore, walletId: string) => db.collection(AGENT_OWNER_HALTS_COLLECTION).doc(walletId);

/** Unknown = block: a stored halt this code cannot read stops the caller instead of reading as "not halted". */
export function parseOwnerHalt(snapshot: Pick<DocumentSnapshot, 'exists' | 'data'>, walletId: string): OwnerHaltDocument | null {
  if (!snapshot.exists) return null;
  const d = snapshot.data() as Partial<OwnerHaltDocument> | undefined;
  const whole = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (d?.schema !== 'agent-owner-halt/v1' || d.wallet_id !== walletId || typeof d.halted !== 'boolean'
    || !whole(d.generation) || !whole(d.signed_at_ms) || !whole(d.event_at_ms) || !whole(d.epoch)) {
    throw new OwnerHaltError(503, 'owner_halt_unreadable');
  }
  return d as OwnerHaltDocument;
}

export async function readOwnerHalt(db: Firestore, walletId: string, txn?: Transaction): Promise<OwnerHaltDocument | null> {
  const ref = refOf(db, walletId);
  return parseOwnerHalt(txn ? await txn.get(ref) : await ref.get(), walletId);
}

/** Is this presenter halted now? People have no halt record. Throws when it cannot be read. */
export async function isHalted(db: Firestore, walletId: string, txn?: Transaction): Promise<boolean> {
  return (await readOwnerHalt(db, walletId, txn))?.halted === true;
}

function stage(txn: Transaction, db: Firestore, kind: 'owner_halted' | 'owner_lifted', doc: OwnerHaltDocument): void {
  // A halt no gate can hear of is not a halt: refuse it instead of recording it.
  if (!stageStandingFeedEvent(txn, db, {
    kind, presenterWalletId: doc.wallet_id, epoch: doc.epoch, atMs: doc.event_at_ms,
    sourceId: `${doc.wallet_id}|${doc.generation}`,
  })) throw new OwnerHaltError(503, 'standing_feed_unavailable');
}

export interface OwnerHaltResult {
  readonly agent_wallet_id: string;
  readonly halted: boolean;
  /** False when the agent was already in that state. */
  readonly changed: boolean;
}

/** Apply one owner-signed halt or lift. */
export async function applyOwnerHalt(db: Firestore, input: {
  readonly action: OwnerHaltAction;
  readonly agentWalletId: string;
  readonly signedAtMs: number;
  readonly signature: string;
}, nowMs: number = Date.now()): Promise<OwnerHaltResult> {
  if (Math.abs(nowMs - input.signedAtMs) > OWNER_HALT_FRESHNESS_MS) throw new OwnerHaltError(401, 'signature_expired');
  let signer: string;
  try {
    signer = ethers.verifyMessage(ownerHaltSigningText(input), input.signature).toLowerCase();
  } catch {
    throw new OwnerHaltError(401, 'signature_invalid');
  }
  const halted = input.action === 'halt';
  return db.runTransaction(async (txn) => {
    const [agentSnap, prior] = await Promise.all([
      txn.get(db.collection('agent_wallets').doc(input.agentWalletId)),
      readOwnerHalt(db, input.agentWalletId, txn),
    ]);
    const agent = agentSnap.exists ? agentSnap.data() as Record<string, unknown> : null;
    // One answer for "no such agent" and "not yours", so the route cannot be used to look agents up.
    if (!agent || typeof agent.linked_human_address !== 'string' || agent.linked_human_address.toLowerCase() !== signer) {
      throw new OwnerHaltError(403, 'not_the_owner');
    }
    if (prior && input.signedAtMs <= prior.signed_at_ms) {
      // The same signature again gets the same answer; anything older is a replay.
      if (input.signedAtMs === prior.signed_at_ms && prior.halted === halted) {
        return { agent_wallet_id: input.agentWalletId, halted, changed: false };
      }
      throw new OwnerHaltError(409, 'signature_out_of_date');
    }
    const changed = (prior?.halted ?? false) !== halted;
    const rotations = agent.rotation_count ?? 0;
    if (typeof rotations !== 'number' || !Number.isSafeInteger(rotations) || rotations < 0) {
      throw new OwnerHaltError(503, 'key_epoch_unavailable');
    }
    const next: OwnerHaltDocument = {
      schema: 'agent-owner-halt/v1',
      wallet_id: input.agentWalletId,
      halted,
      generation: (prior?.generation ?? 0) + (changed ? 1 : 0),
      signed_at_ms: input.signedAtMs,
      event_at_ms: changed ? Math.max(nowMs, (prior?.event_at_ms ?? 0) + 1) : prior?.event_at_ms ?? 0,
      epoch: changed ? rotations : prior?.epoch ?? rotations,
    };
    if (changed) stage(txn, db, halted ? 'owner_halted' : 'owner_lifted', next);
    txn.set(refOf(db, input.agentWalletId), next);
    return { agent_wallet_id: input.agentWalletId, halted, changed };
  });
}

/** Carry an active halt to the handle of the agent's new key. Call with the state read before writes. */
export function carryOwnerHaltAcrossRotation(txn: Transaction, db: Firestore, prior: OwnerHaltDocument | null, newEpoch: number, rotatedAtMs: number): void {
  if (prior?.halted !== true) return;
  const next: OwnerHaltDocument = {
    ...prior,
    generation: prior.generation + 1,
    // After the rotation's own event, which carries `rotatedAtMs`.
    event_at_ms: Math.max(rotatedAtMs, prior.event_at_ms) + 1,
    epoch: newEpoch,
  };
  stage(txn, db, 'owner_halted', next);
  txn.set(refOf(db, prior.wallet_id), next);
}

/** When the link ends, nobody is left who could lift the halt, so it ends too. */
export function endOwnerHaltWithLink(txn: Transaction, db: Firestore, prior: OwnerHaltDocument | null, nowMs: number): void {
  if (prior?.halted !== true) return;
  const next: OwnerHaltDocument = {
    ...prior, halted: false, generation: prior.generation + 1, event_at_ms: Math.max(nowMs, prior.event_at_ms + 1),
  };
  stage(txn, db, 'owner_lifted', next);
  txn.set(refOf(db, prior.wallet_id), next);
}
