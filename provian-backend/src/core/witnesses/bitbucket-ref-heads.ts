/**
 * The relay's own record of a registered Bitbucket repository's branch and tag heads.
 *
 * THE RULE. Bitbucket records no push, and a push delivery is the registrant's
 * own claim (the per-install secret is theirs): its `old` tip and the branches
 * it names could be anything. So what a push introduced is never read from the
 * delivery. It is Bitbucket's own commit graph asked a question the relay frames
 * from its own record: the commits reachable from the pushed tip and from NONE of
 * the heads the relay has ever recorded for the repository. The delivery's
 * pre-push tips may only add exclusions, never remove one.
 *
 * - SNAPSHOT. Every branch and tag head at registration (read over SSH with the
 *   registration's own deploy key, or from Bitbucket's API), or, for a repository
 *   registered before the relay kept this record, when a read token is given or
 *   by the one-time backfill. Until a repository has a snapshot, its pushes are
 *   held, never minted.
 * - FRONTIER (`heads`). The snapshot plus every tip a processed push moved a
 *   branch to: what a push is measured against. A recorded head that is an
 *   ancestor of a newer recorded tip (a parent of a commit the push introduced)
 *   adds nothing to the question while that tip exists, so it leaves the frontier
 *   but is never forgotten: it is kept under the tip that covers it (`covered`).
 * - A head Bitbucket no longer has (garbage-collected after a force push) leaves
 *   the frontier, and the heads it covered return to it: exclusion coverage is
 *   never lost, only re-expressed by the heads that still exist.
 *
 * The snapshot is kept apart (`snapshot_heads`, `snapshot_at_ms`): a push held
 * while the repository had no snapshot can later be asked about against a
 * snapshot taken BEFORE that push arrived, and never against one taken after it.
 */
import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';

export const BITBUCKET_REF_HEADS_COLLECTION = 'bitbucket_ref_heads_v1';

/** A record past this many heads takes no more: its repository's pushes are held (fail closed). */
export const BITBUCKET_RECORDED_HEADS_MAX = 5000;

const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface BitbucketRefHeadsRecord {
  readonly schema_version: 'bitbucket-ref-heads/v1';
  readonly project_path: string;
  readonly repo_uuid: string;
  /** The heads the repository had when the snapshot was taken (never changes). */
  readonly snapshot_heads: readonly string[];
  readonly snapshot_at_ms: number;
  readonly snapshot_source: 'registration_ssh' | 'api' | 'backfill';
  /** The heads a push is measured against now (snapshot + processed tips, compacted). */
  readonly heads: readonly string[];
  /** Recorded heads a frontier head covers (its ancestors), restored if it disappears. */
  readonly covered: Readonly<Record<string, readonly string[]>>;
  readonly updated_at_ms: number;
}

export function bitbucketRefHeadsDocId(projectPath: string, repoUuid: string): string {
  return crypto.createHash('sha256').update(`bitbucket-ref-heads:v1\0${projectPath}\0${repoUuid.toLowerCase()}`).digest('hex');
}

function cleanHeads(heads: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const head of heads) {
    if (typeof head === 'string' && FULL_SHA_RE.test(head.toLowerCase())) out.add(head.toLowerCase());
  }
  return [...out].sort();
}

function isRecord(value: unknown, projectPath: string, repoUuid: string): value is BitbucketRefHeadsRecord {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return v.schema_version === 'bitbucket-ref-heads/v1'
    && v.project_path === projectPath && v.repo_uuid === repoUuid.toLowerCase()
    && Array.isArray(v.snapshot_heads) && Array.isArray(v.heads)
    && typeof v.snapshot_at_ms === 'number' && Number.isFinite(v.snapshot_at_ms)
    && cleanHeads(v.heads).length === v.heads.length
    && v.covered !== null && typeof v.covered === 'object' && !Array.isArray(v.covered)
    && Object.entries(v.covered as Record<string, unknown>).every(([head, list]) =>
      FULL_SHA_RE.test(head) && Array.isArray(list) && cleanHeads(list).length === list.length);
}

/** How many heads a record carries in all (frontier + every covered list): its size bound. */
export function bitbucketRecordSize(record: Pick<BitbucketRefHeadsRecord, 'heads' | 'covered'>): number {
  return record.heads.length + Object.values(record.covered).reduce((n, list) => n + list.length, 0);
}

/**
 * The heads that stand in for `missing` ones: each missing head's covered ancestors,
 * followed down through any of them that are missing too. Exclusion coverage is
 * re-expressed, never dropped.
 */
export function bitbucketReplacementHeads(
  record: Pick<BitbucketRefHeadsRecord, 'covered'>,
  missing: readonly string[],
): string[] {
  const gone = new Set(missing.map((m) => m.toLowerCase()));
  const out = new Set<string>();
  const stack = [...gone];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const head = stack.pop() as string;
    if (seen.has(head)) continue;
    seen.add(head);
    for (const ancestor of record.covered[head] ?? []) {
      if (gone.has(ancestor)) stack.push(ancestor);
      else out.add(ancestor);
    }
  }
  return [...out].sort();
}

/** The repository's record, or null when the relay has none (its pushes are then held). */
export async function readBitbucketRefHeads(
  db: Firestore,
  projectPath: string,
  repoUuid: string,
): Promise<BitbucketRefHeadsRecord | null> {
  const snap = await db.collection(BITBUCKET_REF_HEADS_COLLECTION).doc(bitbucketRefHeadsDocId(projectPath, repoUuid)).get();
  const data: unknown = snap.exists ? snap.data() : null;
  return isRecord(data, projectPath, repoUuid) ? data : null;
}

/**
 * Record a snapshot. A repository with no record gets one; a repository that has
 * one keeps its original snapshot, and the heads read now are only ADDED to its
 * frontier (more exclusions, never fewer). Returns whether a snapshot was created.
 */
export async function recordBitbucketRefSnapshot(
  db: Firestore,
  params: {
    readonly projectPath: string;
    readonly repoUuid: string;
    readonly heads: readonly string[];
    readonly source: BitbucketRefHeadsRecord['snapshot_source'];
    readonly nowMs?: number;
  },
): Promise<'created' | 'merged' | 'full'> {
  const nowMs = params.nowMs ?? Date.now();
  const heads = cleanHeads(params.heads);
  const ref = db.collection(BITBUCKET_REF_HEADS_COLLECTION).doc(bitbucketRefHeadsDocId(params.projectPath, params.repoUuid));
  return db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const existing: unknown = snap.exists ? snap.data() : null;
    if (!isRecord(existing, params.projectPath, params.repoUuid)) {
      if (heads.length > BITBUCKET_RECORDED_HEADS_MAX) return 'full';
      const record: BitbucketRefHeadsRecord = {
        schema_version: 'bitbucket-ref-heads/v1',
        project_path: params.projectPath,
        repo_uuid: params.repoUuid.toLowerCase(),
        snapshot_heads: heads,
        snapshot_at_ms: nowMs,
        snapshot_source: params.source,
        heads,
        covered: {},
        updated_at_ms: nowMs,
      };
      txn.set(ref, record);
      return 'created';
    }
    const merged = cleanHeads([...existing.heads, ...heads]);
    if (bitbucketRecordSize({ heads: merged, covered: existing.covered }) > BITBUCKET_RECORDED_HEADS_MAX) return 'full';
    txn.set(ref, { ...existing, heads: merged, updated_at_ms: nowMs });
    return 'merged';
  });
}

/**
 * After a push was asked about: add the tip Bitbucket answered for, move every
 * frontier head that is an ancestor of it (`ancestors`: parents of commits the push
 * introduced) under the tip as covered, and replace each head Bitbucket said it no
 * longer has (`missing`) by the heads it covered. Never creates a record (a
 * repository without a snapshot stays without one), never forgets a head.
 */
export async function recordBitbucketPushedHeads(
  db: Firestore,
  params: {
    readonly projectPath: string;
    readonly repoUuid: string;
    readonly tip?: string | null;
    readonly ancestors?: readonly string[];
    readonly missing?: readonly string[];
    readonly nowMs?: number;
  },
): Promise<'recorded' | 'no_record' | 'full'> {
  const nowMs = params.nowMs ?? Date.now();
  const tip = typeof params.tip === 'string' && FULL_SHA_RE.test(params.tip.toLowerCase()) ? params.tip.toLowerCase() : null;
  const missing = cleanHeads(params.missing ?? []).filter((m) => m !== tip);
  const ref = db.collection(BITBUCKET_REF_HEADS_COLLECTION).doc(bitbucketRefHeadsDocId(params.projectPath, params.repoUuid));
  return db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const existing: unknown = snap.exists ? snap.data() : null;
    if (!isRecord(existing, params.projectPath, params.repoUuid)) return 'no_record';
    const covered: Record<string, string[]> = Object.fromEntries(
      Object.entries(existing.covered).map(([head, list]) => [head, [...list]]));
    let heads = new Set(existing.heads);
    // A head that is gone: out of the frontier, its covered heads back in (its entry kept).
    if (missing.length > 0) {
      const gone = new Set(missing);
      heads = new Set([...heads].filter((h) => !gone.has(h)));
      for (const replacement of bitbucketReplacementHeads({ covered }, missing)) heads.add(replacement);
    }
    if (tip !== null) {
      const ancestors = new Set(cleanHeads(params.ancestors ?? []).filter((a) => a !== tip));
      const nowCovered = [...heads].filter((h) => ancestors.has(h));
      for (const head of nowCovered) heads.delete(head);
      if (nowCovered.length > 0) covered[tip] = cleanHeads([...(covered[tip] ?? []), ...nowCovered]);
      heads.add(tip);
    }
    const next = { heads: cleanHeads([...heads]), covered };
    if (bitbucketRecordSize(next) > BITBUCKET_RECORDED_HEADS_MAX) return 'full';
    txn.set(ref, { ...existing, ...next, updated_at_ms: nowMs });
    return 'recorded';
  });
}

/** The parents a listed Bitbucket commit names (its `parents[].hash`). */
export function bitbucketCommitParents(commit: Record<string, unknown>): string[] {
  const parents = Array.isArray(commit.parents) ? commit.parents : [];
  return cleanHeads(parents.map((p) => (p !== null && typeof p === 'object' ? (p as Record<string, unknown>).hash : null)));
}

/** Read every branch and tag head from `git ls-remote --heads --tags` output (peeled tags preferred). */
export function parseLsRemoteHeads(stdout: string): string[] {
  const byRef = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const [oid, name] = line.trim().split(/\s+/);
    if (!oid || !name || !FULL_SHA_RE.test(oid.toLowerCase())) continue;
    if (!/^refs\/(?:heads|tags)\//.test(name)) continue;
    // An annotated tag is listed twice: the tag object, then `^{}`, the commit it names.
    const peeled = name.endsWith('^{}');
    const ref = peeled ? name.slice(0, -3) : name;
    if (peeled || !byRef.has(ref)) byRef.set(ref, oid.toLowerCase());
  }
  return cleanHeads([...byRef.values()]);
}
