/**
 * Standing-feed events — the relay side of the public standing feed.
 *
 * A key rotation, a device revocation, an adverse standing event, an adverse gate outcome, a gate's
 * withdrawal of one, or an owner's halt or lift stages one
 * event IN THE SAME TRANSACTION as the change it reports, under a deterministic id, so the change and
 * its feed event land together or not at all. Staged events carry no sequence number: the feed
 * publisher assigns sequence numbers in its own transaction, chains them, and writes the static
 * files a CDN serves. Gates poll the CDN, never the relay.
 *
 * An event names the presenter only by its standing handle for the affected key epoch (and a device
 * by its device reference) — values only a gate that received that presenter's presentation holds.
 */
import crypto from 'crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { deviceRef, loadStandingHandleSecret, presenterHandle } from './handles';

export const STANDING_FEED_EVENTS_COLLECTION = 'standing_feed_events_v1';

export const STANDING_FEED_EVENT_KINDS = ['key_rotated', 'device_revoked', 'adverse_event', 'adverse_outcome', 'outcome_withdrawn', 'owner_halted', 'owner_lifted'] as const;
export type StandingFeedEventKind = (typeof STANDING_FEED_EVENT_KINDS)[number];

/** A staged (not yet sequenced) event. `seq` is set by the publisher. */
export interface StandingFeedEventDoc {
  readonly kind: StandingFeedEventKind;
  readonly handle: string;
  readonly device_ref?: string;
  readonly at_ms: number;
  /** False while staged; the publisher sets it true in the transaction that assigns `seq`. */
  readonly sequenced: boolean;
  /** Set by the publisher when the event is sequenced into a segment. */
  readonly seq?: number;
}

export interface StandingFeedEventInput {
  readonly kind: StandingFeedEventKind;
  /** The presenter wallet id (agent wallet id or human wallet id) — never published. */
  readonly presenterWalletId: string;
  /** The key epoch whose handle the event is published under (for a rotation: the OLD epoch). */
  readonly epoch: number;
  readonly deviceId?: string;
  readonly atMs: number;
  /** A stable identifier of the reported change (rotation id, device id + time, PE id, outcome id). */
  readonly sourceId: string;
}

/** Deterministic event id: staging the same change twice writes the same document. */
export function standingFeedEventId(input: Pick<StandingFeedEventInput, 'kind' | 'sourceId'>): string {
  return crypto.createHash('sha256').update(`${input.kind}|${input.sourceId}`, 'utf8').digest('hex');
}

/** Build the event document, or null when the feed is not configured (no handle secret). */
export function buildStandingFeedEvent(
  input: StandingFeedEventInput,
  env: Record<string, string | undefined> = process.env,
): { id: string; doc: StandingFeedEventDoc } | null {
  const secret = loadStandingHandleSecret(env);
  if (!secret) return null;
  const doc: StandingFeedEventDoc = {
    kind: input.kind,
    handle: presenterHandle(secret, input.presenterWalletId, input.epoch),
    ...(input.deviceId ? { device_ref: deviceRef(secret, input.deviceId) } : {}),
    at_ms: input.atMs,
    sequenced: false,
  };
  return { id: standingFeedEventId(input), doc };
}

/** Stage an event inside the caller's transaction. Returns false when the feed is not configured. */
export function stageStandingFeedEvent(
  txn: Pick<Transaction, 'set'>,
  db: Pick<Firestore, 'collection'>,
  input: StandingFeedEventInput,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const built = buildStandingFeedEvent(input, env);
  if (!built) return false;
  // `set` with the deterministic id: a retried transaction re-stages the same document, never a second.
  txn.set(db.collection(STANDING_FEED_EVENTS_COLLECTION).doc(built.id) as never, built.doc as never);
  return true;
}
