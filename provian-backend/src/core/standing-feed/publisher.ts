/**
 * Standing-feed publisher — turns staged events into the signed, hash-chained static files gates poll.
 *
 * Sources stage events (`events.ts`) in the transaction that makes the change, with no sequence
 * number. One run of this publisher:
 *
 *  1. takes the publishing lease (one publisher at a time; a run that finds a live lease does nothing);
 *  2. reads the stored head (`standing_feed_state_v1/head`) and one bounded page of unsequenced events,
 *     ordered by `at_ms` then id;
 *  3. builds ONE new segment holding those events under consecutive sequence numbers after the head,
 *     each entry chained to the one before (`prev = sha256:<hex>(canonicalJson(previous entry))`, the
 *     first entry ever chained to 64 zeros), the segment chained to the previous segment;
 *  4. writes the segment file to the sink (`feed/v1/segments/<first seq>.json`) BEFORE anything is
 *     recorded — a sink failure leaves every event unsequenced for the next run;
 *  5. in one transaction, re-checks that the head has not moved and that every event is still
 *     unsequenced, marks them sequenced, and advances the head;
 *  6. rewrites `feed/v1/halts.json` (every handle halted now) and then `feed/v1/head.json`.
 *
 * Every file is a compact JWS (`typ` `provian-standing-feed+jwt`) under the presentation signing key,
 * whose public half is the published JWKS.
 *
 * Gaps and re-sequencing are impossible by construction: sequence numbers are assigned only in the
 * transaction that also advances the head, and that transaction refuses if the head moved. A segment
 * file is written before it is referenced; once the head names it, no run writes that name again
 * (the next segment starts after it). The single exception is the empty first segment written while
 * the feed has never carried an event: it is replaced by the first segment that does, which holds the
 * same name and the same (null) predecessor. The head is the only file rewritten on every run, so its
 * `generated_at` tells a gate how fresh its view is.
 *
 * Unknown = block: a missing signing key, a malformed stored head or a malformed staged event stops
 * the run with nothing sequenced.
 */
import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { canonicalJson } from '../presentation/disclosure-request';
import { loadPresentationSigningKey, signCompactJws, type PresentationSigningKey } from '../presentation/signer';
import { STANDING_FEED_EVENTS_COLLECTION, STANDING_FEED_EVENT_KINDS, type StandingFeedEventKind } from './events';
import { FEED_HALTS_PATH, FEED_HEAD_PATH, feedSegmentPath, type StandingFeedSink } from './sink';

export const STANDING_FEED_STATE_COLLECTION = 'standing_feed_state_v1';
export const STANDING_FEED_HEAD_DOC = 'head';
export const STANDING_FEED_LEASE_DOC = 'lease';
export const STANDING_FEED_TYP = 'provian-standing-feed+jwt';
export const STANDING_FEED_HALTS_DOC = 'halts';
export const STANDING_HALTS_TYP = 'provian-standing-halts+jwt';
export const FEED_GENESIS_PREV = `sha256:${'0'.repeat(64)}`;
/** The issuer every feed file names (gates refuse any other). */
export const STANDING_FEED_ISSUER = 'https://provian.ai';
/** Events per segment. Bounded below the 500-write transaction limit (one write per event + the head). */
export const STANDING_FEED_PAGE_SIZE = 400;
/** A run takes seconds; the lease outlives any plausible run by a wide margin. */
export const STANDING_FEED_LEASE_MS = 10 * 60 * 1000;
/** How soon a gate should expect the next head (the scheduler's cadence). */
export const STANDING_FEED_NEXT_BY_SECONDS_ENV = 'STANDING_FEED_PUBLISH_INTERVAL_SECONDS';
const DEFAULT_NEXT_BY_SECONDS = 300;

const SHA256_TAGGED_RE = /^sha256:[0-9a-f]{64}$/;

export function sha256Tagged(value: unknown): string {
  return `sha256:${crypto.createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`;
}

export interface FeedEntry {
  readonly seq: number;
  readonly at: number;
  readonly handle: string;
  readonly kind: StandingFeedEventKind;
  readonly device_ref?: string;
  readonly prev: string;
}

export interface FeedSegment {
  readonly v: 1;
  readonly iss: typeof STANDING_FEED_ISSUER;
  readonly segment: number;
  readonly entries: readonly FeedEntry[];
  readonly prev_segment_sha256: string | null;
}

/** The stored head (Firestore), the source of truth the head file is written from. */
export interface FeedHeadState {
  readonly latest_seq: number;
  readonly latest_entry_sha256: string | null;
  /** 0 until the first file is written. */
  readonly latest_segment: number;
  readonly segment_sha256: string | null;
}

export const EMPTY_FEED_HEAD: FeedHeadState = { latest_seq: 0, latest_entry_sha256: null, latest_segment: 0, segment_sha256: null };

export class StandingFeedPublishError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'StandingFeedPublishError';
  }
}

function isSafeNonNeg(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Parse the stored head; a malformed head refuses (never re-started from zero). */
export function parseFeedHeadState(raw: unknown): FeedHeadState {
  if (raw === undefined || raw === null) return EMPTY_FEED_HEAD;
  const r = raw as Record<string, unknown>;
  const hashOrNull = (v: unknown): v is string | null => v === null || (typeof v === 'string' && SHA256_TAGGED_RE.test(v));
  if (!isSafeNonNeg(r.latest_seq) || !isSafeNonNeg(r.latest_segment)
    || !hashOrNull(r.latest_entry_sha256) || !hashOrNull(r.segment_sha256)) {
    throw new StandingFeedPublishError('standing_feed_head_state_invalid');
  }
  if (r.latest_seq > 0 && (r.latest_entry_sha256 === null || r.segment_sha256 === null || r.latest_segment < 1 || r.latest_segment > r.latest_seq)) {
    throw new StandingFeedPublishError('standing_feed_head_state_invalid');
  }
  return {
    latest_seq: r.latest_seq,
    latest_entry_sha256: r.latest_entry_sha256 as string | null,
    latest_segment: r.latest_segment,
    segment_sha256: r.segment_sha256 as string | null,
  };
}

export interface StagedFeedEvent {
  readonly id: string;
  readonly kind: StandingFeedEventKind;
  readonly handle: string;
  readonly device_ref?: string;
  readonly at_ms: number;
}

/** Parse one staged event; a malformed or already-sequenced event refuses the run. */
export function parseStagedFeedEvent(id: string, raw: unknown): StagedFeedEvent {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (!(STANDING_FEED_EVENT_KINDS as readonly unknown[]).includes(r.kind)
    || typeof r.handle !== 'string' || r.handle.length === 0
    || (r.device_ref !== undefined && (typeof r.device_ref !== 'string' || r.device_ref.length === 0))
    || !isSafeNonNeg(r.at_ms) || r.sequenced !== false || r.seq !== undefined) {
    throw new StandingFeedPublishError(`standing_feed_event_malformed:${id}`);
  }
  return {
    id,
    kind: r.kind as StandingFeedEventKind,
    handle: r.handle,
    ...(typeof r.device_ref === 'string' ? { device_ref: r.device_ref } : {}),
    at_ms: r.at_ms,
  };
}

/** Pure: the next segment and the head it produces. Exported for the suite. */
export function buildFeedSegment(head: FeedHeadState, events: readonly StagedFeedEvent[]): { segment: FeedSegment; next: FeedHeadState } {
  if (events.length === 0) throw new StandingFeedPublishError('standing_feed_empty_segment');
  const firstSeq = head.latest_seq + 1;
  let prev = head.latest_entry_sha256 ?? FEED_GENESIS_PREV;
  const entries: FeedEntry[] = [];
  events.forEach((e, i) => {
    const entry: FeedEntry = {
      seq: firstSeq + i,
      at: Math.floor(e.at_ms / 1000),
      handle: e.handle,
      kind: e.kind,
      ...(e.device_ref !== undefined ? { device_ref: e.device_ref } : {}),
      prev,
    };
    prev = sha256Tagged(entry);
    entries.push(entry);
  });
  // The feed's first segment with entries has no predecessor (it replaces the empty first segment).
  const segment: FeedSegment = {
    v: 1,
    iss: STANDING_FEED_ISSUER,
    segment: firstSeq,
    entries,
    prev_segment_sha256: head.latest_seq === 0 ? null : head.segment_sha256,
  };
  return {
    segment,
    next: {
      latest_seq: firstSeq + events.length - 1,
      latest_entry_sha256: prev,
      latest_segment: firstSeq,
      segment_sha256: sha256Tagged(segment),
    },
  };
}

/** The empty first segment, written once while the feed has never carried an event. */
export const EMPTY_FIRST_SEGMENT: FeedSegment = { v: 1, iss: STANDING_FEED_ISSUER, segment: 1, entries: [], prev_segment_sha256: null };

export function feedHeadPayload(head: FeedHeadState, nowMs: number, nextBySeconds: number): Record<string, unknown> {
  const generatedAt = Math.floor(nowMs / 1000);
  return {
    v: 1,
    iss: STANDING_FEED_ISSUER,
    latest_seq: head.latest_seq,
    latest_segment: head.latest_segment,
    segment_sha256: head.segment_sha256,
    generated_at: generatedAt,
    next_by: generatedAt + nextBySeconds,
  };
}

/**
 * The handles halted after `entries`, in feed order. A rotated handle is retired, so it leaves the
 * list; the rotation's own `owner_halted` entry names the new one.
 */
export function haltedHandlesAfter(before: readonly string[], entries: readonly Pick<FeedEntry, 'handle' | 'kind'>[]): string[] {
  const halted = new Set(before);
  for (const e of entries) {
    if (e.kind === 'owner_halted') halted.add(e.handle);
    else if (e.kind === 'owner_lifted' || e.kind === 'key_rotated') halted.delete(e.handle);
  }
  return [...halted].sort();
}

/** Parse the stored list. Absent is empty; malformed refuses, so a halt can never drop out silently. */
export function parseHaltedHandles(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const handles = (raw as { handles?: unknown }).handles;
  if (!Array.isArray(handles) || !handles.every((h) => typeof h === 'string' && h.length > 0)) {
    throw new StandingFeedPublishError('standing_feed_halts_state_invalid');
  }
  return handles as string[];
}

export function feedHaltsPayload(handles: readonly string[], head: Pick<FeedHeadState, 'latest_seq'>, nowMs: number): Record<string, unknown> {
  return { iss: STANDING_FEED_ISSUER, as_of_seq: head.latest_seq, at: Math.floor(nowMs / 1000), handles };
}

export interface PublishStandingFeedDeps {
  readonly db: Firestore;
  readonly sink: StandingFeedSink;
  readonly env?: Record<string, string | undefined>;
  readonly nowMs?: () => number;
  readonly pageSize?: number;
  /** Identifies this run's lease (default: random). */
  readonly holder?: string;
}

export type PublishStandingFeedResult =
  | { readonly status: 'busy' }
  | { readonly status: 'idle' | 'published'; readonly sequenced: number; readonly latest_seq: number; readonly segment: number; readonly more: boolean };

function nextBySeconds(env: Record<string, string | undefined>): number {
  const raw = Number(env[STANDING_FEED_NEXT_BY_SECONDS_ENV]);
  return Number.isSafeInteger(raw) && raw >= 60 && raw <= 86_400 ? raw : DEFAULT_NEXT_BY_SECONDS;
}

async function acquireLease(db: Firestore, holder: string, nowMs: number): Promise<boolean> {
  const ref = db.collection(STANDING_FEED_STATE_COLLECTION).doc(STANDING_FEED_LEASE_DOC);
  return db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const d = snap.exists ? (snap.data() as Record<string, unknown>) : null;
    if (d && d.holder !== holder && typeof d.expires_at_ms === 'number' && d.expires_at_ms > nowMs) return false;
    txn.set(ref, { holder, expires_at_ms: nowMs + STANDING_FEED_LEASE_MS });
    return true;
  });
}

/** Read the lease (inside a transaction when one is given) and refuse unless this run still holds it. */
async function assertLeaseHeld(
  db: Firestore,
  holder: string,
  nowMs: number,
  txn?: FirebaseFirestore.Transaction,
): Promise<void> {
  const ref = db.collection(STANDING_FEED_STATE_COLLECTION).doc(STANDING_FEED_LEASE_DOC);
  const snap = txn ? await txn.get(ref) : await ref.get();
  const d = snap.exists ? (snap.data() as Record<string, unknown>) : null;
  if (!d || d.holder !== holder || typeof d.expires_at_ms !== 'number' || d.expires_at_ms <= nowMs) {
    throw new StandingFeedPublishError('standing_feed_lease_lost');
  }
}

async function releaseLease(db: Firestore, holder: string): Promise<void> {
  const ref = db.collection(STANDING_FEED_STATE_COLLECTION).doc(STANDING_FEED_LEASE_DOC);
  await db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    if (snap.exists && (snap.data() as Record<string, unknown>).holder === holder) txn.delete(ref);
  });
}

function signFeedFile(payload: unknown, key: PresentationSigningKey): string {
  return signCompactJws(payload, key, STANDING_FEED_TYP);
}

/** One publisher run. Throws {@link StandingFeedPublishError} (or the sink's error) with nothing sequenced. */
export async function publishStandingFeed(deps: PublishStandingFeedDeps): Promise<PublishStandingFeedResult> {
  const env = deps.env ?? process.env;
  const now = deps.nowMs ?? Date.now;
  const key = loadPresentationSigningKey(env);
  if (!key.ok) throw new StandingFeedPublishError(`standing_feed_signing_key_unavailable:${key.reason}`);
  const pageSize = Math.max(1, Math.min(deps.pageSize ?? STANDING_FEED_PAGE_SIZE, STANDING_FEED_PAGE_SIZE));
  const holder = deps.holder ?? crypto.randomBytes(12).toString('hex');
  const { db, sink } = deps;
  if (!(await acquireLease(db, holder, now()))) return { status: 'busy' };
  try {
    const headRef = db.collection(STANDING_FEED_STATE_COLLECTION).doc(STANDING_FEED_HEAD_DOC);
    const headSnap = await headRef.get();
    let head = parseFeedHeadState(headSnap.exists ? headSnap.data() : null);
    const haltsRef = db.collection(STANDING_FEED_STATE_COLLECTION).doc(STANDING_FEED_HALTS_DOC);
    // Written before the head, so a gate that reads the head finds a list at least as new.
    const putHalts = async (handles: readonly string[], at: FeedHeadState): Promise<void> => {
      await assertLeaseHeld(db, holder, now());
      await sink.put(FEED_HALTS_PATH, signCompactJws(feedHaltsPayload(handles, at, now()), key.key, STANDING_HALTS_TYP));
    };

    const page = await db.collection(STANDING_FEED_EVENTS_COLLECTION)
      .where('sequenced', '==', false)
      .orderBy('at_ms', 'asc')
      .limit(pageSize)
      .get();
    const events = page.docs
      .map((d) => parseStagedFeedEvent(d.id, d.data()))
      .sort((a, b) => (a.at_ms - b.at_ms) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    if (events.length === 0) {
      if (head.latest_segment === 0) {
        // The feed has never been written: publish its empty first segment so a gate can start.
        await assertLeaseHeld(db, holder, now());
        await sink.put(feedSegmentPath(EMPTY_FIRST_SEGMENT.segment), signFeedFile(EMPTY_FIRST_SEGMENT, key.key), { ifNoneMatch: '*' });
        const first: FeedHeadState = { latest_seq: 0, latest_entry_sha256: null, latest_segment: 1, segment_sha256: sha256Tagged(EMPTY_FIRST_SEGMENT) };
        await db.runTransaction(async (txn) => {
          await assertLeaseHeld(db, holder, now(), txn);
          const fresh = await txn.get(headRef);
          const cur = parseFeedHeadState(fresh.exists ? fresh.data() : null);
          if (cur.latest_segment !== 0) throw new StandingFeedPublishError('standing_feed_head_moved');
          txn.set(headRef, { ...first, updated_at_ms: now() });
        });
        head = first;
      }
      await putHalts(parseHaltedHandles((await haltsRef.get()).data()), head);
      await assertLeaseHeld(db, holder, now());
      await sink.put(FEED_HEAD_PATH, signFeedFile(feedHeadPayload(head, now(), nextBySeconds(env)), key.key));
      return { status: 'idle', sequenced: 0, latest_seq: head.latest_seq, segment: head.latest_segment, more: false };
    }

    const { segment, next } = buildFeedSegment(head, events);
    // The segment file exists before anything references it. A failure here sequences nothing.
    // Only the lease holder writes a segment name, and only the lease holder can record it below.
    await assertLeaseHeld(db, holder, now());
    await sink.put(feedSegmentPath(segment.segment), signFeedFile(segment, key.key), segment.segment > 1 ? { ifNoneMatch: '*' } : undefined);

    const eventsCol = db.collection(STANDING_FEED_EVENTS_COLLECTION);
    let halted: string[] = [];
    await db.runTransaction(async (txn) => {
      await assertLeaseHeld(db, holder, now(), txn);
      const fresh = await txn.get(headRef);
      const cur = parseFeedHeadState(fresh.exists ? fresh.data() : null);
      if (cur.latest_seq !== head.latest_seq || cur.latest_entry_sha256 !== head.latest_entry_sha256) {
        throw new StandingFeedPublishError('standing_feed_head_moved');
      }
      halted = haltedHandlesAfter(parseHaltedHandles((await txn.get(haltsRef)).data()), segment.entries);
      const refs = events.map((e) => eventsCol.doc(e.id));
      const snaps = await Promise.all(refs.map((r) => txn.get(r)));
      snaps.forEach((s, i) => {
        if (!s.exists) throw new StandingFeedPublishError(`standing_feed_event_vanished:${events[i].id}`);
        parseStagedFeedEvent(events[i].id, s.data());
      });
      refs.forEach((r, i) => {
        txn.update(r, { sequenced: true, seq: segment.entries[i].seq, segment: segment.segment });
      });
      txn.set(headRef, { ...next, updated_at_ms: now() });
      txn.set(haltsRef, { handles: halted, as_of_seq: next.latest_seq });
    });

    await putHalts(halted, next);
    // Recorded, and re-verify lease before overwriting head.json so a stalled worker never clobbers a newer head.
    await assertLeaseHeld(db, holder, now());
    await sink.put(FEED_HEAD_PATH, signFeedFile(feedHeadPayload(next, now(), nextBySeconds(env)), key.key));
    return { status: 'published', sequenced: events.length, latest_seq: next.latest_seq, segment: segment.segment, more: events.length === pageSize };
  } finally {
    await releaseLease(db, holder).catch(() => undefined);
  }
}
