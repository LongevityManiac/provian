/**
 * One forge witness per commit, whatever forge, repository or person delivers it.
 *
 * THE RULE. Every commit a push introduces mints exactly once, however many
 * commits the push carries and however many people push it. Moving a ref onto
 * work that already exists earns nothing new. A git commit id is the commit's
 * own content address, so it names the same work in every repository and fork:
 * the ledger is keyed by the commit id alone, never by the actor, the
 * repository or the delivery.
 *
 * The first forge delivery that records a minting PE for a commit holds the
 * commit's entry. A GitHub delivery (signed by GitHub) and a GitLab or
 * Bitbucket delivery the provider has already confirmed take the entry before
 * the PE is recorded. A GitLab or Bitbucket delivery the provider has not
 * confirmed yet only checks that no other witness holds the entry, and takes it
 * when the provider later confirms the held PE: an unconfirmed delivery is the
 * registrant's own claim, so it can never lock a commit away from the person who
 * really pushed it.
 *
 * The holder key names exactly one witness: `<provider>:<delivery id>:<commit>`
 * for an intake-time record (a retried delivery finds its own key and goes on),
 * or `pe:<pe id>` for a held PE confirmed later. Only relay code writes it.
 */

import type { Firestore } from 'firebase-admin/firestore';

export const FORGE_COMMIT_LEDGER_COLLECTION = 'forge_commit_witnesses_v1';

const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export type ForgeLedgerProvider = 'github' | 'gitlab' | 'bitbucket';

export interface ForgeCommitLedgerEntry {
  readonly schema_version: 'forge-commit-witness/v1';
  readonly commit_sha: string;
  readonly holder_key: string;
  readonly provider: ForgeLedgerProvider;
  readonly repo: string;
  readonly actor_id: string;
  readonly claimed_at_ms: number;
  /** The PE the holder recorded for the commit, once it has (absent until then). */
  readonly pe_id?: string;
}

export type ForgeLedgerClaim = 'claimed' | 'already_held' | 'held_by_other';

/** The holder key of a delivery that records a confirmed commit at intake. */
export function deliveryHolderKey(provider: ForgeLedgerProvider, deliveryId: string, commitSha: string): string {
  return `${provider}:${deliveryId}:${commitSha.toLowerCase()}`;
}

/** The holder key of a held PE the provider confirmed later. */
export function heldPeHolderKey(peId: string): string {
  return `pe:${peId}`;
}

function ledgerRef(db: Firestore, commitSha: string) {
  const sha = commitSha.trim().toLowerCase();
  if (!FULL_SHA_RE.test(sha)) throw new Error('forge_commit_ledger_sha_invalid');
  return db.collection(FORGE_COMMIT_LEDGER_COLLECTION).doc(`c_${sha}`);
}

function peOf(data: unknown): string | null {
  if (data === null || typeof data !== 'object') return null;
  const pe = (data as Record<string, unknown>).pe_id;
  return typeof pe === 'string' && pe.length > 0 ? pe : null;
}

function holderOf(data: unknown): string | null {
  if (data === null || typeof data !== 'object') return null;
  const key = (data as Record<string, unknown>).holder_key;
  return typeof key === 'string' && key.length > 0 ? key : null;
}

/**
 * Take the commit's entry for `holderKey`, or report who holds it. An entry this
 * holder already took answers `already_held` (a retry of the same witness goes on);
 * an entry held by any other witness answers `held_by_other`, and that witness
 * records nothing that mints. An unreadable entry is held by someone (Unknown = Block).
 * The same PE under another key (its delivery's key, and `pe:<id>`) is the same
 * holder: `already_held`.
 */
export async function claimForgeCommit(
  db: Firestore,
  params: {
    readonly commitSha: string;
    readonly holderKey: string;
    readonly provider: ForgeLedgerProvider;
    readonly repo: string;
    readonly actorId: string;
    readonly nowMs?: number;
    /** The PE this claim is for, when the claimant already knows it. */
    readonly peId?: string;
  },
): Promise<ForgeLedgerClaim> {
  const ref = ledgerRef(db, params.commitSha);
  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      if (holderOf(snap.data()) === params.holderKey) return 'already_held';
      return params.peId !== undefined && peOf(snap.data()) === params.peId ? 'already_held' : 'held_by_other';
    }
    const entry: ForgeCommitLedgerEntry = {
      schema_version: 'forge-commit-witness/v1',
      commit_sha: params.commitSha.trim().toLowerCase(),
      holder_key: params.holderKey,
      provider: params.provider,
      repo: params.repo,
      actor_id: params.actorId,
      claimed_at_ms: params.nowMs ?? Date.now(),
      ...(params.peId !== undefined ? { pe_id: params.peId } : {}),
    };
    tx.set(ref, { ...entry });
    return 'claimed';
  });
}

/** Whether a witness other than `holderKey` (or any witness, when null) holds the commit. */
export async function forgeCommitHeldByOther(
  db: Firestore,
  commitSha: string,
  holderKey: string | null,
): Promise<boolean> {
  const snap = await ledgerRef(db, commitSha).get();
  if (!snap.exists) return false;
  return holderKey === null || holderOf(snap.data()) !== holderKey;
}

/** The PE the commit's holder recorded, or null (no entry, or its holder has recorded none yet). */
export async function forgeCommitHolderPe(
  db: Firestore,
  commitSha: string,
  holderKey: string,
): Promise<{ readonly held: boolean; readonly peId: string | null }> {
  const snap = await ledgerRef(db, commitSha).get();
  if (!snap.exists || holderOf(snap.data()) !== holderKey) return { held: false, peId: null };
  return { held: true, peId: peOf(snap.data()) };
}

/**
 * After the holder recorded its PE: note which PE holds the commit, so the same PE
 * named under another key (a backfill's `pe:<id>`) is recognized as the same holder.
 * Only the entry's own holder writes it, and only once. Best-effort.
 */
export async function recordForgeCommitPe(
  db: Firestore,
  commitSha: string,
  holderKey: string,
  peId: string,
): Promise<void> {
  try {
    const ref = ledgerRef(db, commitSha);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists || holderOf(snap.data()) !== holderKey || peOf(snap.data()) !== null) return;
      tx.set(ref, { ...(snap.data() as Record<string, unknown>), pe_id: peId });
    });
  } catch (err) {
    console.warn('[ForgeCommitLedger] pe id not recorded:', err instanceof Error ? err.message : 'unknown');
  }
}
