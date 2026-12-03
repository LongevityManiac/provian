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
 *   but is kept under the tip that covers it (`covered`, newest first), with
 *   whatever it covered itself kept beneath it: each frontier head carries the
 *   history it covers as a small tree (`covered` in pre-order, `covered_sizes`
 *   the size of each entry's subtree), so a merge keeps each side's own history.
 * - A head Bitbucket no longer has (garbage-collected after a force push) leaves
 *   the frontier, and every head it covered directly returns to it, each with its
 *   OWN history beneath it: exclusion coverage is re-expressed by the heads that
 *   still exist. A covered entry that is gone gives way to the entries beneath it.
 * - BOUNDED. Only a frontier head carries covered history; each head it covers
 *   directly keeps at most {@link BITBUCKET_COVERED_CHAIN_MAX} entries with its
 *   history (the oldest generations let go first), and at most that many heads
 *   are covered directly (a tip covering more leaves the rest in the frontier).
 *   A branch taking pushes one after another keeps a record of its frontier
 *   times (1 + that bound), however many pushes it takes.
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

/** The most entries one directly covered head keeps with its history, and the most heads covered directly. */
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
   * For a frontier head: the recorded heads it covers (its ancestors), as a tree in
   * pre-order, newest first. The top-level entries are the heads it covered directly.
   */
  readonly covered: Readonly<Record<string, readonly string[]>>;
  /** For each entry of `covered`, how many entries after it are beneath it (its subtree). */
  readonly covered_sizes: Readonly<Record<string, readonly number[]>>;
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

/** One covered head and the heads it covered in turn. */
interface CoveredNode { readonly sha: string; kids: CoveredNode[] }

/** A pre-order list and its subtree sizes as a tree; null when they do not describe one. */
function decodeCovered(list: readonly unknown[], sizes: readonly unknown[]): CoveredNode[] | null {
  if (list.length !== sizes.length) return null;
  let at = 0;
  const read = (end: number): CoveredNode[] | null => {
    const out: CoveredNode[] = [];
    while (at < end) {
      const sha = list[at];
      const size = sizes[at];
      if (typeof sha !== 'string' || !FULL_SHA_RE.test(sha)) return null;
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || at + 1 + size > end) return null;
      at += 1;
      const kids = read(at + size);
      if (kids === null) return null;
      out.push({ sha, kids });
    }
    return out;
  };
  return read(list.length);
}

function encodeCovered(nodes: readonly CoveredNode[]): { list: string[]; sizes: number[] } {
  const list: string[] = [];
  const sizes: number[] = [];
  const walk = (node: CoveredNode): void => {
    const at = list.length;
    list.push(node.sha);
    sizes.push(0);
    for (const kid of node.kids) walk(kid);
    sizes[at] = list.length - at - 1;
  };
  for (const node of nodes) walk(node);
  return { list, sizes };
}

/** Every entry with its depth (top level = 1) and pre-order position, and its parent's list. */
function coveredEntries(nodes: CoveredNode[]): Array<{ node: CoveredNode; depth: number; order: number; siblings: CoveredNode[] }> {
  const out: Array<{ node: CoveredNode; depth: number; order: number; siblings: CoveredNode[] }> = [];
  const walk = (list: CoveredNode[], depth: number): void => {
    for (const node of list) {
      out.push({ node, depth, order: out.length, siblings: list });
      walk(node.kids, depth + 1);
    }
  };
  walk(nodes, 1);
  return out;
}

/**
 * Let go of entries until at most `max` remain, the deepest (oldest generations)
 * first and, within one depth, the last in order; entries above `minDepth` are
 * never let go. An entry goes only after everything beneath it has gone.
 */
function trimCovered(forests: CoveredNode[][], max: number, minDepth: number): void {
  const entries = forests.flatMap((nodes) => coveredEntries(nodes));
  let excess = entries.length - max;
  if (excess <= 0) return;
  const byAge = entries.filter((e) => e.depth >= minDepth)
    .sort((a, b) => (b.depth - a.depth) || (b.order - a.order));
  for (const entry of byAge) {
    if (excess <= 0) break;
    const i = entry.siblings.indexOf(entry.node);
    if (i >= 0) { entry.siblings.splice(i, 1); excess -= 1; }
  }
}

/** Each directly covered head keeps at most the bound in entries with its history. */
function boundEachDirect(nodes: CoveredNode[]): void {
  for (const node of nodes) trimCovered([node.kids], BITBUCKET_COVERED_CHAIN_MAX - 1, 1);
}

/** Drop the `gone` entries (the entries beneath one take its place) and repeated ones (first kept). */
function pruneCovered(nodes: readonly CoveredNode[], gone: ReadonlySet<string>, seen: Set<string>): CoveredNode[] {
  const out: CoveredNode[] = [];
  for (const node of nodes) {
    if (gone.has(node.sha) || seen.has(node.sha)) {
      out.push(...pruneCovered(node.kids, gone, seen));
      continue;
    }
    seen.add(node.sha);
    out.push({ sha: node.sha, kids: pruneCovered(node.kids, gone, seen) });
  }
  return out;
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
  const sizes = v.covered_sizes;
  if (covered === null || typeof covered !== 'object' || Array.isArray(covered)) return false;
  if (sizes === null || typeof sizes !== 'object' || Array.isArray(sizes)) return false;
  const c = covered as Record<string, unknown>;
  const z = sizes as Record<string, unknown>;
  if (Object.keys(c).length !== Object.keys(z).length) return false;
  return Object.entries(c).every(([head, list]) => frontier.has(head) && Array.isArray(list)
    && Array.isArray(z[head]) && decodeCovered(list, z[head] as unknown[]) !== null);
}

/** How many heads a record carries in all (frontier + every covered entry): its size. */
export function bitbucketRecordSize(record: Pick<BitbucketRefHeadsRecord, 'heads' | 'covered'>): number {
  return record.heads.length + Object.values(record.covered).reduce((n, list) => n + list.length, 0);
}

type HeadState = Pick<BitbucketRefHeadsRecord, 'heads' | 'covered' | 'covered_sizes'>;

function forestsOf(record: HeadState): Map<string, CoveredNode[]> {
  const forests = new Map<string, CoveredNode[]>();
  for (const head of record.heads) {
    const nodes = decodeCovered(record.covered[head] ?? [], record.covered_sizes[head] ?? []);
    if (nodes !== null && nodes.length > 0) forests.set(head, nodes);
  }
  return forests;
}

/**
 * The heads a record can never let go of: its frontier and every directly covered
 * head (older covered history may be let go). At the bound, the record takes no
 * more and its repository's pushes are held.
 */
export function bitbucketRecordFull(record: HeadState): boolean {
  const direct = [...forestsOf(record).values()].reduce((n, nodes) => n + nodes.length, 0);
  return record.heads.length + direct >= BITBUCKET_RECORDED_HEADS_MAX;
}

/**
 * The record's heads after a push was asked about (pure). `missing`: heads Bitbucket
 * no longer has. Each leaves every covered history (the entries beneath it take its
 * place), and a frontier head among them gives back every head it covered directly,
 * each with its own history beneath it. `tip`: the tip Bitbucket answered for. Every
 * frontier head among `ancestors` goes under it, with its own history. Returns null
 * when the record could not hold the result.
 */
export function applyBitbucketHeadChanges(
  record: HeadState,
  params: { readonly tip?: string | null; readonly ancestors?: readonly string[]; readonly missing?: readonly string[] },
): HeadState | null {
  const tip = typeof params.tip === 'string' && FULL_SHA_RE.test(params.tip.toLowerCase()) ? params.tip.toLowerCase() : null;
  const gone = new Set(cleanHeads(params.missing ?? []).filter((m) => m !== tip));
  const heads = new Set(record.heads);
  const forests = new Map<string, CoveredNode[]>();
  for (const [head, nodes] of forestsOf(record)) {
    const pruned = pruneCovered(nodes, new Set([...gone, head]), new Set());
    if (pruned.length > 0) forests.set(head, pruned);
  }
  /** `head` back in the frontier, with `nodes` beneath it (after any history it already had). */
  const restore = (head: string, nodes: readonly CoveredNode[]): void => {
    heads.add(head);
    const merged = pruneCovered([...(forests.get(head) ?? []), ...nodes], new Set([head]), new Set());
    if (merged.length > 0) forests.set(head, merged);
    else forests.delete(head);
  };

  // A head that is gone: out of the frontier, each head it covered directly back in with its own history.
  for (const head of [...gone].sort()) {
    if (!heads.has(head)) continue;
    heads.delete(head);
    const nodes = forests.get(head) ?? [];
    forests.delete(head);
    for (const node of nodes) restore(node.sha, node.kids);
  }

  if (tip !== null) {
    const ancestors = new Set(cleanHeads(params.ancestors ?? []).filter((a) => a !== tip));
    const nowCovered = [...heads].filter((h) => ancestors.has(h)).sort();
    const top: CoveredNode[] = nowCovered.map((sha) => ({ sha, kids: forests.get(sha) ?? [] }));
    for (const sha of nowCovered) { heads.delete(sha); forests.delete(sha); }
    const all = pruneCovered([...top, ...(forests.get(tip) ?? [])], new Set([tip]), new Set());
    forests.delete(tip);
    // A tip covering more heads than the bound leaves the rest in the frontier, each with its history.
    for (const node of all.slice(BITBUCKET_COVERED_CHAIN_MAX)) restore(node.sha, node.kids);
    const kept = all.slice(0, BITBUCKET_COVERED_CHAIN_MAX);
    if (kept.length > 0) forests.set(tip, kept);
    heads.add(tip);
  }

  for (const [head, nodes] of forests) {
    if (!heads.has(head)) { forests.delete(head); continue; }
    boundEachDirect(nodes);
  }
  const frontier = cleanHeads([...heads]);
  const direct = [...forests.values()].reduce((n, nodes) => n + nodes.length, 0);
  if (frontier.length + direct > BITBUCKET_RECORDED_HEADS_MAX) return null;
  // In all at most the record bound: the oldest generations go first, never a direct head.
  trimCovered([...forests.values()], BITBUCKET_RECORDED_HEADS_MAX - frontier.length, 2);
  const covered: Record<string, string[]> = {};
  const coveredSizes: Record<string, number[]> = {};
  for (const head of [...forests.keys()].sort()) {
    const { list, sizes } = encodeCovered(forests.get(head) as CoveredNode[]);
    if (list.length === 0) continue;
    covered[head] = list;
    coveredSizes[head] = sizes;
  }
  return { heads: frontier, covered, covered_sizes: coveredSizes };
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
        covered_sizes: {},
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
