/**
 * Held push ranges: a push whose commits the relay could not read in full at
 * intake is never cut short. Its range (the pushed tip, and what to measure it
 * against) is kept here, and the hourly sweep reads the rest from the provider
 * later and records each commit exactly as intake would have.
 *
 * - GitHub: a delivery lists at most 2048 commits. The rest are read with the
 *   GitHub App's installation token (or anonymously, for a public repository)
 *   from GitHub's compare of the push's `before...after`.
 * - GitLab: a delivery lists at most 20 commits. The rest come from GitLab's
 *   compare (`before..after`, or, for a new branch, the default branch), and
 *   every commit is still confirmed on its own.
 * - Bitbucket: what a push introduced is always Bitbucket's own commit graph
 *   asked against the heads the relay recorded (bitbucket-ref-heads.ts). When
 *   Bitbucket could not be asked, or the repository had no snapshot yet, or the
 *   answer was bounded, the range is kept with exactly the exclusions it had
 *   when the delivery arrived.
 *
 * A range is closed only when it has been read to its end; until then it is
 * asked again with backoff. A range never mints by itself: each commit it names
 * goes through the same attribution, provider confirmation, replay guard,
 * cross-actor guard and per-commit ledger as a commit a delivery listed.
 */
import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';

export const FORGE_PUSH_RANGES_COLLECTION = 'forge_push_ranges_v1';

export type ForgePushRangeProvider = 'github' | 'gitlab' | 'bitbucket';

const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface ForgePushRangeRecord {
  readonly schema_version: 'forge-push-range/v1';
  readonly provider: ForgePushRangeProvider;
  /** GitHub: installation id; GitLab: project id; Bitbucket: repository UUID (normalized). */
  readonly installation_id: string;
  /** The proven path (GitLab/Bitbucket) or `owner/repo` (GitHub). */
  readonly project_path: string;
  /** The wallet whose install delivered the push. */
  readonly install_user_id: string;
  readonly delivery_id: string;
  readonly branch: string;
  readonly tip_sha: string;
  /** GitHub/GitLab: the push's `before` (null for a new branch). */
  readonly base_sha: string | null;
  /** Bitbucket: the exclusions as they stood when the delivery arrived. */
  readonly exclude_shas: readonly string[];
  /**
   * Bitbucket: whether `exclude_shas` includes the relay's recorded heads. False
   * when the repository had no snapshot then; such a range is asked about only
   * against a snapshot taken before `received_at_ms`, and otherwise stays held.
   */
  readonly heads_recorded: boolean;
  /** Where a bounded read resumes (provider-specific), or null to start from the beginning. */
  readonly resume: string | null;
  /** The delivery's pusher fields, exactly as intake attributes by (GitHub sender, GitLab user, Bitbucket actor). */
  readonly pusher: Readonly<Record<string, string | number | boolean | null>>;
  /** GitHub only: the repository's numeric id and default branch, from the signed delivery. */
  readonly repository_id: number | null;
  readonly default_branch: string | null;
  /**
   * GitHub only: the listed commits the delivery itself called not new (`distinct:
   * false`). Everything they descend from is already in the repository.
   */
  readonly known_shas?: readonly string[];
  /** GitHub only: the other branch and tag heads read when the push arrived (best effort; null if unread). */
  readonly intake_heads?: readonly string[] | null;
  readonly received_at_ms: number;
  readonly created_at_ms: number;
  readonly state: 'pending' | 'done';
  readonly attempts: number;
  /** When the sweep asks next; null once done. */
  readonly due_at_ms: number | null;
  /** Set only until the first ask: fresh ranges are read first, so a backlog never starves them. */
  readonly fresh_due_at_ms?: number | null;
  readonly last_reason: string | null;
}

export function forgePushRangeDocId(provider: ForgePushRangeProvider, installationId: string, deliveryId: string, branch: string, tip: string): string {
  return crypto.createHash('sha256').update(`forge-push-range:v1\0${provider}\0${installationId}\0${deliveryId}\0${branch}\0${tip}`).digest('hex');
}

export function isForgePushRangeRecord(value: unknown): value is ForgePushRangeRecord {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 1024;
  return v.schema_version === 'forge-push-range/v1'
    && (v.provider === 'github' || v.provider === 'gitlab' || v.provider === 'bitbucket')
    && str(v.installation_id) && str(v.project_path) && str(v.install_user_id) && str(v.delivery_id) && str(v.branch)
    && typeof v.tip_sha === 'string' && FULL_SHA_RE.test(v.tip_sha)
    && (v.base_sha === null || (typeof v.base_sha === 'string' && FULL_SHA_RE.test(v.base_sha)))
    && Array.isArray(v.exclude_shas) && v.exclude_shas.every((x) => typeof x === 'string' && FULL_SHA_RE.test(x))
    && typeof v.heads_recorded === 'boolean'
    && (v.resume === null || str(v.resume))
    && v.pusher !== null && typeof v.pusher === 'object'
    && (v.known_shas === undefined || (Array.isArray(v.known_shas) && v.known_shas.every((x) => typeof x === 'string' && FULL_SHA_RE.test(x))))
    && (v.intake_heads === undefined || v.intake_heads === null
      || (Array.isArray(v.intake_heads) && v.intake_heads.every((x) => typeof x === 'string' && FULL_SHA_RE.test(x))))
    && typeof v.received_at_ms === 'number' && Number.isFinite(v.received_at_ms)
    && (v.state === 'pending' || v.state === 'done')
    && typeof v.attempts === 'number';
}

/** Keep a range to read later. Idempotent: a range already kept for the same delivery, branch and tip stays as it is. */
export async function holdForgePushRange(
  db: Firestore,
  params: Omit<ForgePushRangeRecord, 'schema_version' | 'state' | 'attempts' | 'due_at_ms' | 'last_reason' | 'created_at_ms' | 'resume'
    | 'repository_id' | 'default_branch' | 'exclude_shas' | 'heads_recorded' | 'base_sha' | 'known_shas' | 'intake_heads'> & {
    readonly known_shas?: readonly string[];
    readonly intake_heads?: readonly string[] | null;
    readonly base_sha?: string | null;
    readonly exclude_shas?: readonly string[];
    readonly heads_recorded?: boolean;
    readonly resume?: string | null;
    readonly repository_id?: number | null;
    readonly default_branch?: string | null;
    readonly reason: string;
    readonly nowMs?: number;
  },
): Promise<void> {
  const nowMs = params.nowMs ?? Date.now();
  const ref = db.collection(FORGE_PUSH_RANGES_COLLECTION)
    .doc(forgePushRangeDocId(params.provider, params.installation_id, params.delivery_id, params.branch, params.tip_sha));
  const record: ForgePushRangeRecord = {
    schema_version: 'forge-push-range/v1',
    provider: params.provider,
    installation_id: params.installation_id,
    project_path: params.project_path,
    install_user_id: params.install_user_id,
    delivery_id: params.delivery_id,
    branch: params.branch,
    tip_sha: params.tip_sha.toLowerCase(),
    base_sha: params.base_sha ? params.base_sha.toLowerCase() : null,
    exclude_shas: [...new Set((params.exclude_shas ?? []).map((x) => x.toLowerCase()))].sort(),
    heads_recorded: params.heads_recorded ?? false,
    resume: params.resume ?? null,
    pusher: params.pusher,
    repository_id: params.repository_id ?? null,
    default_branch: params.default_branch ?? null,
    ...(params.provider === 'github' ? {
      known_shas: [...new Set((params.known_shas ?? []).map((x) => x.toLowerCase()))],
      intake_heads: params.intake_heads === undefined || params.intake_heads === null
        ? null : [...new Set(params.intake_heads.map((x) => x.toLowerCase()))].sort(),
    } : {}),
    received_at_ms: params.received_at_ms,
    created_at_ms: nowMs,
    state: 'pending',
    attempts: 0,
    due_at_ms: nowMs,
    fresh_due_at_ms: nowMs,
    last_reason: params.reason,
  };
  await db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    if (snap.exists) return;
    txn.set(ref, record);
  });
  console.warn('[ForgePushRange] held', {
    provider: params.provider, installation_id: params.installation_id, delivery_id: params.delivery_id, reason: params.reason,
  });
}

/** Backoff between asks: 1h, doubling, at most a day. */
export function nextRangeAttemptAtMs(nowMs: number, attempts: number): number {
  const hour = 60 * 60 * 1000;
  return nowMs + Math.min(24 * hour, hour * 2 ** Math.max(0, attempts - 1));
}

/** A range is read for at most this long; one never readable by then is closed for good. */
export const FORGE_PUSH_RANGE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The ranges to read now, fairly: ranges never yet asked about come first (up to
 * half the page), then the rest oldest-due first. A backlog of ranges waiting on
 * their backoff can never starve a fresh push.
 */
export async function listDueForgePushRanges(
  db: Firestore,
  nowMs: number,
  limit: number,
): Promise<Array<{ id: string; record: ForgePushRangeRecord | null }>> {
  const read = async (field: 'fresh_due_at_ms' | 'due_at_ms', n: number) => (await db.collection(FORGE_PUSH_RANGES_COLLECTION)
    .where(field, '<=', nowMs)
    .orderBy(field, 'asc')
    .limit(n)
    .get()).docs;
  const fresh = await read('fresh_due_at_ms', Math.max(1, Math.ceil(limit / 2)));
  const rest = await read('due_at_ms', limit);
  const seen = new Set<string>();
  const out: Array<{ id: string; record: ForgePushRangeRecord | null }> = [];
  for (const doc of [...fresh, ...rest]) {
    if (seen.has(doc.id) || out.length >= limit) continue;
    seen.add(doc.id);
    const data: unknown = doc.data();
    out.push({ id: doc.id, record: isForgePushRangeRecord(data) ? data : null });
  }
  return out;
}

/** The outcome of reading (part of) a held range. */
export type ForgePushRangeStep =
  /** Read to its end: every commit it names went through intake's checks. */
  | { readonly kind: 'done'; readonly recorded: number }
  /** Read further, but not to its end: resume here next time. */
  | { readonly kind: 'progress'; readonly recorded: number; readonly resume: string }
  /** Not readable now (or not yet answerable): ask again later. */
  | { readonly kind: 'retry'; readonly reason: string; readonly excludeShas?: readonly string[]; readonly headsRecorded?: boolean }
  /** The install is gone or changed hands: the range credits no one. */
  | { readonly kind: 'abandon'; readonly reason: string };

export async function settleForgePushRange(
  db: Firestore,
  id: string,
  record: ForgePushRangeRecord,
  step: ForgePushRangeStep,
  nowMs: number,
): Promise<void> {
  const ref = db.collection(FORGE_PUSH_RANGES_COLLECTION).doc(id);
  if (step.kind === 'done' || step.kind === 'abandon') {
    await ref.set({
      ...record, state: 'done', due_at_ms: null, fresh_due_at_ms: null, resume: null,
      last_reason: step.kind === 'abandon' ? step.reason : null,
    });
    return;
  }
  if (step.kind === 'progress') {
    await ref.set({ ...record, resume: step.resume, attempts: 0, due_at_ms: nowMs, fresh_due_at_ms: null, last_reason: 'bounded_read' });
    return;
  }
  const attempts = record.attempts + 1;
  await ref.set({
    ...record,
    ...(step.excludeShas !== undefined ? { exclude_shas: [...step.excludeShas] } : {}),
    ...(step.headsRecorded !== undefined ? { heads_recorded: step.headsRecorded } : {}),
    attempts,
    due_at_ms: nextRangeAttemptAtMs(nowMs, attempts),
    fresh_due_at_ms: null,
    last_reason: step.reason,
  });
}
