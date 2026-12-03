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
 *   branch to. A recorded head that is an ancestor of a newer recorded tip (a
 *   parent of a commit the push introduced) adds nothing and is dropped, so the
 *   record stays small. A head Bitbucket no longer has (garbage-collected after a
 *   force push) is dropped when Bitbucket says it is gone.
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
  /** Every head the relay has recorded (snapshot + processed tips), compacted. */
  readonly heads: readonly string[];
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
    && cleanHeads(v.heads).length === v.heads.length;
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
        updated_at_ms: nowMs,
      };
      txn.set(ref, record);
      return 'created';
    }
    const merged = cleanHeads([...existing.heads, ...heads]);
    if (merged.length > BITBUCKET_RECORDED_HEADS_MAX) return 'full';
    txn.set(ref, { ...existing, heads: merged, updated_at_ms: nowMs });
    return 'merged';
  });
}

/**
 * After a push was asked about: add each tip Bitbucket answered for, drop every
 * recorded head that is an ancestor of one (`ancestors`: parents of commits the
 * push introduced), and drop heads Bitbucket said it no longer has. Never
 * creates a record (a repository without a snapshot stays without one).
 */
export async function recordBitbucketPushedHeads(
  db: Firestore,
  params: {
    readonly projectPath: string;
    readonly repoUuid: string;
    readonly tips: readonly string[];
    readonly ancestors?: readonly string[];
    readonly missing?: readonly string[];
    readonly nowMs?: number;
  },
): Promise<'recorded' | 'no_record' | 'full'> {
  const nowMs = params.nowMs ?? Date.now();
  const tips = cleanHeads(params.tips);
  const drop = new Set([...cleanHeads(params.ancestors ?? []), ...cleanHeads(params.missing ?? [])]);
  for (const tip of tips) drop.delete(tip);
  const ref = db.collection(BITBUCKET_REF_HEADS_COLLECTION).doc(bitbucketRefHeadsDocId(params.projectPath, params.repoUuid));
  return db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const existing: unknown = snap.exists ? snap.data() : null;
    if (!isRecord(existing, params.projectPath, params.repoUuid)) return 'no_record';
    const heads = cleanHeads([...existing.heads.filter((head) => !drop.has(head)), ...tips]);
    if (heads.length > BITBUCKET_RECORDED_HEADS_MAX) return 'full';
    txn.set(ref, { ...existing, heads, updated_at_ms: nowMs });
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
