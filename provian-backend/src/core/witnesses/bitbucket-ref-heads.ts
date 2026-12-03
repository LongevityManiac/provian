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
 *   but is kept under the tip that covers it (`covered`, newest first).
 * - A head Bitbucket no longer has (garbage-collected after a force push) leaves
 *   the frontier, and the heads it covered directly return to it, each keeping
 *   what was covered beneath it: exclusion coverage is re-expressed by the heads
 *   that still exist.
 * - BOUNDED. Only a frontier head has a covered list, and each list keeps at most
 *   the most recent {@link BITBUCKET_COVERED_CHAIN_MAX} entries, so the record is
 *   never larger than its frontier times (1 + that bound), however many pushes a
 *   branch takes. A tip covering several heads at once keeps any beyond the bound
 *   in the frontier, so a head is only ever let go from the old end of a chain.
 *
 * The snapshot is kept apart (`snapshot_heads`, `snapshot_at_ms`): a push held
 * while the repository had no snapshot can later be asked about against a
 * snapshot taken BEFORE that push arrived, and never against one taken after it.
 */
import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';

export const BITBUCKET_REF_HEADS_COLLECTION = 'bitbucket_ref_heads_v1';

/** A record past this many heads in all takes no more: its repository's pushes are held (fail closed). */
export const BITBUCKET_RECORDED_HEADS_MAX = 5000;

/** The most covered heads one frontier head keeps (newest first); older ones are let go. */
export const BITBUCKET_COVERED_CHAIN_MAX = 32;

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
  /**
   * For a frontier head: the recorded heads it covers (its ancestors), newest first,
   * at most {@link BITBUCKET_COVERED_CHAIN_MAX}. Restored if the head disappears.
   */
  readonly covered: Readonly<Record<string, readonly string[]>>;
  /**
   * How many leading entries of each covered list the head covered directly (each a
   * frontier head when it was covered); these return together if it disappears,
   * the rest stay beneath the first of them.
   */
  readonly covered_direct: Readonly<Record<string, number>>;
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

/** Valid full shas, deduplicated, ORDER KEPT (a covered list is newest first). */
function orderedHeads(heads: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const head of heads) {
    if (typeof head === 'string' && FULL_SHA_RE.test(head.toLowerCase())) out.add(head.toLowerCase());
  }
  return [...out];
}

function isRecord(value: unknown, projectPath: string, repoUuid: string): value is BitbucketRefHeadsRecord {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (!(v.schema_version === 'bitbucket-ref-heads/v1'
    && v.project_path === projectPath && v.repo_uuid === repoUuid.toLowerCase()
    && Array.isArray(v.snapshot_heads) && Array.isArray(v.heads)
    && typeof v.snapshot_at_ms === 'number' && Number.isFinite(v.snapshot_at_ms)
    && cleanHeads(v.heads).length === v.heads.length)) return false;
  const frontier = new Set(v.heads as string[]);
  const covered = v.covered;
  const direct = v.covered_direct;
  if (covered === null || typeof covered !== 'object' || Array.isArray(covered)) return false;
  if (direct === null || typeof direct !== 'object' || Array.isArray(direct)) return false;
  const coveredOk = Object.entries(covered as Record<string, unknown>).every(([head, list]) =>
    frontier.has(head) && Array.isArray(list) && list.length <= BITBUCKET_COVERED_CHAIN_MAX
    && orderedHeads(list).length === list.length);
  const directOk = Object.entries(direct as Record<string, unknown>).every(([head, n]) => {
    const list = (covered as Record<string, unknown>)[head];
    return Array.isArray(list) && typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= list.length;
  });
  return coveredOk && directOk;
}

/** How many heads a record carries in all (frontier + every covered list): its size. */
export function bitbucketRecordSize(record: Pick<BitbucketRefHeadsRecord, 'heads' | 'covered'>): number {
  return record.heads.length + Object.values(record.covered).reduce((n, list) => n + list.length, 0);
}

/**
 * The heads a record can never let go of: its frontier and every directly covered
 * head (older covered entries may be trimmed). At the bound, the record takes no
 * more and its repository's pushes are held.
 */
export function bitbucketRecordFull(record: Pick<BitbucketRefHeadsRecord, 'heads' | 'covered_direct'>): boolean {
  const direct = Object.values(record.covered_direct).reduce((n, k) => n + k, 0);
  return record.heads.length + direct >= BITBUCKET_RECORDED_HEADS_MAX;
}

type HeadState = Pick<BitbucketRefHeadsRecord, 'heads' | 'covered' | 'covered_direct'>;

/**
 * The record's heads after a push was asked about (pure). `missing`: heads Bitbucket
 * no longer has — each leaves the frontier and every list, and a frontier head
 * among them gives back the heads it covered directly (the next ones slide in for
 * any of those that are gone too), the first of them keeping the rest of its list.
 * `tip`: the tip Bitbucket answered for — every frontier head among `ancestors` goes
 * under it, its own list merged in, newest first, bounded. Returns null when the
 * record could not hold the result.
 */
export function applyBitbucketHeadChanges(
  record: HeadState,
  params: { readonly tip?: string | null; readonly ancestors?: readonly string[]; readonly missing?: readonly string[] },
): HeadState | null {
  const tip = typeof params.tip === 'string' && FULL_SHA_RE.test(params.tip.toLowerCase()) ? params.tip.toLowerCase() : null;
  const gone = new Set(cleanHeads(params.missing ?? []).filter((m) => m !== tip));
  const heads = new Set(record.heads);
  const chains = new Map<string, string[]>();
  const direct = new Map<string, number>();
  for (const head of heads) {
    const list = (record.covered[head] ?? []).filter((h) => !gone.has(h) && h !== head);
    if (list.length === 0) continue;
    chains.set(head, list);
    direct.set(head, Math.min(list.length, Math.max(0, record.covered_direct[head] ?? 0)));
  }
  const giveTo = (head: string, list: readonly string[], listDirect: number): void => {
    const own = chains.get(head) ?? [];
    const ownDirect = direct.get(head) ?? 0;
    const merged = orderedHeads([...own.slice(0, ownDirect), ...list.slice(0, listDirect), ...own.slice(ownDirect), ...list.slice(listDirect)])
      .filter((h) => h !== head);
    const mergedDirect = Math.min(merged.length, ownDirect + listDirect);
    if (merged.length === 0) return;
    chains.set(head, merged);
    direct.set(head, mergedDirect);
  };

  // A head that is gone: out of the frontier, the heads it covered directly back in.
  for (const head of [...gone].sort()) {
    if (!heads.has(head)) continue;
    heads.delete(head);
    const list = chains.get(head) ?? [];
    const k = direct.get(head) ?? 0;
    chains.delete(head);
    direct.delete(head);
    if (list.length === 0) continue;
    const restored = list.slice(0, Math.max(1, k));
    const rest = list.slice(restored.length);
    for (const back of restored) heads.add(back);
    // The rest of the list stays beneath the first head restored; "restore the next" if it goes too.
    if (rest.length > 0) giveTo(restored[0], rest, Math.min(1, rest.length));
  }

  if (tip !== null) {
    const ancestors = new Set(cleanHeads(params.ancestors ?? []).filter((a) => a !== tip));
    const nowCovered = [...heads].filter((h) => ancestors.has(h)).sort();
    const ownList = chains.get(tip) ?? [];
    const ownDirect = direct.get(tip) ?? 0;
    const directHeads = orderedHeads([...nowCovered, ...ownList.slice(0, ownDirect)]);
    // A tip covering more heads than a list keeps leaves the excess in the frontier.
    const taken = directHeads.slice(0, BITBUCKET_COVERED_CHAIN_MAX);
    for (const stay of directHeads.slice(BITBUCKET_COVERED_CHAIN_MAX)) heads.add(stay);
    const beneath: string[] = [];
    for (const head of taken) {
      if (nowCovered.includes(head)) {
        beneath.push(...(chains.get(head) ?? []));
        heads.delete(head);
        chains.delete(head);
        direct.delete(head);
      }
    }
    const list = orderedHeads([...taken, ...beneath, ...ownList.slice(ownDirect)]).filter((h) => h !== tip);
    chains.delete(tip);
    direct.delete(tip);
    if (list.length > 0) {
      chains.set(tip, list);
      direct.set(tip, Math.min(list.length, taken.length));
    }
    heads.add(tip);
  }

  // Bounded: each list at most the chain bound, never cut below its direct heads.
  for (const [head, list] of chains) {
    if (!heads.has(head)) { chains.delete(head); direct.delete(head); continue; }
    const d = direct.get(head) ?? 0;
    chains.set(head, list.slice(0, Math.max(d, BITBUCKET_COVERED_CHAIN_MAX)));
  }
  const frontier = cleanHeads([...heads]);
  const directSum = [...direct.values()].reduce((n, k) => n + k, 0);
  if (frontier.length + directSum > BITBUCKET_RECORDED_HEADS_MAX) return null;
  // In all at most the record bound: trim the old ends of the longest lists first.
  let cap = BITBUCKET_COVERED_CHAIN_MAX;
  const sizeAt = (c: number): number => frontier.length
    + [...chains].reduce((n, [head, list]) => n + Math.max(direct.get(head) ?? 0, Math.min(list.length, c)), 0);
  while (cap > 0 && sizeAt(cap) > BITBUCKET_RECORDED_HEADS_MAX) cap -= 1;
  const covered: Record<string, string[]> = {};
  const coveredDirect: Record<string, number> = {};
  for (const head of [...chains.keys()].sort()) {
    const d = direct.get(head) ?? 0;
    const list = (chains.get(head) as string[]).slice(0, Math.max(d, cap));
    if (list.length === 0) continue;
    covered[head] = list;
    coveredDirect[head] = Math.min(d, list.length);
  }
  return { heads: frontier, covered, covered_direct: coveredDirect };
}

/**
 * The heads that would stand in for `missing` ones (pure): what
 * {@link applyBitbucketHeadChanges} returns to the frontier. Read from the record
 * as it stood BEFORE they were dropped.
 */
export function bitbucketReplacementHeads(record: HeadState, missing: readonly string[]): string[] {
  const next = applyBitbucketHeadChanges(record, { missing });
  if (next === null) return [];
  const before = new Set(record.heads);
  return next.heads.filter((h) => !before.has(h));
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
        covered_direct: {},
        updated_at_ms: nowMs,
      };
      txn.set(ref, record);
      return 'created';
    }
    const merged = cleanHeads([...existing.heads, ...heads]);
    const next = applyBitbucketHeadChanges({ ...existing, heads: merged }, {});
    if (next === null) return 'full';
    txn.set(ref, { ...existing, ...next, updated_at_ms: nowMs });
    return 'merged';
  });
}

/**
 * After a push was asked about: add the tip Bitbucket answered for, move every
 * frontier head that is an ancestor of it (`ancestors`: parents of commits the push
 * introduced) under the tip as covered, and replace each head Bitbucket said it no
 * longer has (`missing`) by the heads it covered (see
 * {@link applyBitbucketHeadChanges}). Never creates a record (a repository without
 * a snapshot stays without one).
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
  const ref = db.collection(BITBUCKET_REF_HEADS_COLLECTION).doc(bitbucketRefHeadsDocId(params.projectPath, params.repoUuid));
  return db.runTransaction(async (txn) => {
    const snap = await txn.get(ref);
    const existing: unknown = snap.exists ? snap.data() : null;
    if (!isRecord(existing, params.projectPath, params.repoUuid)) return 'no_record';
    const next = applyBitbucketHeadChanges(existing, { tip: params.tip, ancestors: params.ancestors, missing: params.missing });
    if (next === null) return 'full';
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
