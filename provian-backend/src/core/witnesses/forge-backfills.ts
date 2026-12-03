/**
 * One-time, idempotent backfills for the forge witness records the relay keeps:
 *
 * 1. `backfillBitbucketRefSnapshots` — a heads snapshot for every registered
 *    Bitbucket repository that has none (registered before the relay kept them).
 *    Until a repository has one, its pushes are held. Read from Bitbucket's API
 *    with the install's read token when it has one, anonymously otherwise (a
 *    public repository); a repository that cannot be read is reported, and gets
 *    its snapshot when its owner gives a read token.
 *
 * 2. `backfillForgeCommitLedger` — the per-commit forge ledger seeded from every
 *    forge commit witness that actually minted (sealed `eligible`, or `minted`):
 *      - metered forge acts (`meter_act_keys_v1`: a confirmed commit and an
 *        eligible or minted row, nothing held);
 *      - pre-meter forge envelopes (`provenance_envelopes`, whose `pe_history` row
 *        is eligible or minted);
 *      - GitLab/Bitbucket PEs held at intake and confirmed later
 *        (`forge_commit_confirmations_v1` with the confirmation sent, and the PE's
 *        own row eligible or minted).
 *    A refused, still-held or non-minting witness is never seeded: it must not lock
 *    the commit away from its real author. Each is claimed for its own PE (`pe:<id>`,
 *    naming the PE), so the same PE already holding the commit under its delivery's
 *    key is the same holder, not a conflict. A commit two different PEs minted is
 *    reported as a conflict and left to the first claimed.
 *    The relay keeps no other durable record of a minted commit's SHA: a metered act
 *    older than its 31-day key, and every device-lane act, are not on record.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { visitQueryDocuments } from '../provenance/private-store';
import { METER_ACT_KEYS_COLLECTION } from '../meter/meter-store';
import {
  FORGE_COMMIT_CONFIRMATIONS_COLLECTION,
  fetchBitbucketRefHeads,
  installReadToken,
} from './forge-commit-confirmation';

type FetchImpl = typeof fetch;
import {
  claimForgeCommit,
  FORGE_COMMIT_LEDGER_COLLECTION,
  heldPeHolderKey,
  type ForgeLedgerProvider,
} from './forge-commit-ledger';
import { readBitbucketRefHeads, recordBitbucketRefSnapshot } from './bitbucket-ref-heads';
import { installControlProven, SERVICE_INSTALLS_COLLECTION, type ServiceInstallDocument } from './service-installs';

const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FORGE_ACTION_RE = /^service:(github|gitlab|bitbucket)_/;
const LEGACY_ENVELOPES = 'provenance_envelopes';
const PE_HISTORY = 'pe_history';
/** The sealed statuses of a witness that minted (or will, at its sealed value). */
const MINTED_STATUSES: ReadonlySet<string> = new Set(['eligible', 'minted']);

function mintedRow(row: unknown): boolean {
  return row !== null && typeof row === 'object' && MINTED_STATUSES.has(String((row as Record<string, unknown>).mint_status));
}

/** Whether a metered act key is a forge witness that minted: its commit confirmed, its row eligible or minted, nothing held. */
function mintedActKey(data: Record<string, unknown>): boolean {
  return typeof data.commit_sha === 'string' && (data.held_reason === null || data.held_reason === undefined) && mintedRow(data.row);
}

export interface BitbucketSnapshotBackfillResult {
  scanned: number;
  already: number;
  snapshotted: number;
  would_snapshot: number;
  unreadable: Array<{ project_path: string; reason: string }>;
}

export async function backfillBitbucketRefSnapshots(
  db: Firestore,
  options: { readonly apply: boolean; readonly fetchImpl?: FetchImpl; readonly nowMs?: number },
): Promise<BitbucketSnapshotBackfillResult> {
  const result: BitbucketSnapshotBackfillResult = { scanned: 0, already: 0, snapshotted: 0, would_snapshot: 0, unreadable: [] };
  const snap = await db.collection(SERVICE_INSTALLS_COLLECTION).where('provider', '==', 'bitbucket').get();
  for (const doc of snap.docs) {
    const install = doc.data() as ServiceInstallDocument;
    if (install.provider !== 'bitbucket' || install.revoked_at !== null || !installControlProven(install)) continue;
    const projectPath = install.control_proof?.project_path;
    if (typeof projectPath !== 'string') continue;
    result.scanned += 1;
    if (await readBitbucketRefHeads(db, projectPath, install.installation_id) !== null) {
      result.already += 1;
      continue;
    }
    const answer = await fetchBitbucketRefHeads(
      { provider: 'bitbucket', installationId: install.installation_id, projectPath },
      installReadToken(install), options.fetchImpl);
    if (answer.status !== 'listed') {
      result.unreadable.push({ project_path: projectPath, reason: answer.reason });
      continue;
    }
    if (!options.apply) {
      result.would_snapshot += 1;
      continue;
    }
    const written = await recordBitbucketRefSnapshot(db, {
      projectPath, repoUuid: install.installation_id, heads: answer.heads, source: 'backfill', nowMs: options.nowMs,
    });
    if (written === 'full') result.unreadable.push({ project_path: projectPath, reason: 'too_many_heads' });
    else if (written === 'created') result.snapshotted += 1;
    else result.already += 1;
  }
  return result;
}

export interface ForgeLedgerBackfillResult {
  scanned: { metered_acts: number; legacy_envelopes: number; held_confirmations: number };
  /** Witnesses on record that never minted (refused, held, record-only): not seeded. */
  not_minted: number;
  claimed: number;
  already_held: number;
  would_claim: number;
  conflicts: Array<{ commit_sha: string; pe_id: string }>;
}

interface LedgerCandidate {
  readonly sha: string;
  readonly peId: string;
  readonly provider: ForgeLedgerProvider;
  readonly actorId: string;
  readonly repo: string;
}

function providerOf(actionType: unknown): ForgeLedgerProvider | null {
  const m = typeof actionType === 'string' ? FORGE_ACTION_RE.exec(actionType) : null;
  return m === null ? null : m[1] as ForgeLedgerProvider;
}

export async function backfillForgeCommitLedger(
  db: Firestore,
  options: { readonly apply: boolean; readonly nowMs?: number },
): Promise<ForgeLedgerBackfillResult> {
  const result: ForgeLedgerBackfillResult = {
    scanned: { metered_acts: 0, legacy_envelopes: 0, held_confirmations: 0 },
    not_minted: 0,
    claimed: 0, already_held: 0, would_claim: 0, conflicts: [],
  };
  const planned = new Map<string, string>();
  const seed = async (candidate: LedgerCandidate): Promise<void> => {
    const holderKey = heldPeHolderKey(candidate.peId);
    if (!options.apply) {
      // A dry run answers as the run would: against the ledger, and against what it would have claimed so far.
      const entry = (await db.collection(FORGE_COMMIT_LEDGER_COLLECTION).doc(`c_${candidate.sha}`).get());
      const data = entry.exists ? entry.data() as Record<string, unknown>
        : planned.has(candidate.sha) ? { holder_key: heldPeHolderKey(planned.get(candidate.sha) as string), pe_id: planned.get(candidate.sha) } : null;
      if (data !== null && data.holder_key !== holderKey && data.pe_id !== candidate.peId) {
        result.conflicts.push({ commit_sha: candidate.sha, pe_id: candidate.peId });
      } else if (data === null) {
        result.would_claim += 1;
        planned.set(candidate.sha, candidate.peId);
      } else result.already_held += 1;
      return;
    }
    const claim = await claimForgeCommit(db, {
      commitSha: candidate.sha, holderKey, provider: candidate.provider, repo: candidate.repo,
      actorId: candidate.actorId, nowMs: options.nowMs, peId: candidate.peId,
    });
    if (claim === 'claimed') result.claimed += 1;
    else if (claim === 'already_held') result.already_held += 1;
    else result.conflicts.push({ commit_sha: candidate.sha, pe_id: candidate.peId });
  };

  // Recorded forge witnesses first (they minted, or are minting), then held ones.
  await visitQueryDocuments(db.collection(METER_ACT_KEYS_COLLECTION), async (doc) => {
    result.scanned.metered_acts += 1;
    const data = doc.data() as Record<string, unknown>;
    const provider = providerOf(data.action_type);
    const sha = typeof data.commit_sha === 'string' ? data.commit_sha.toLowerCase() : null;
    if (provider === null || sha === null || !FULL_SHA_RE.test(sha) || typeof data.actor_id !== 'string') return;
    if (!mintedActKey(data)) { result.not_minted += 1; return; }
    await seed({ sha, peId: doc.id, provider, actorId: data.actor_id, repo: '' });
  });
  await visitQueryDocuments(db.collection(LEGACY_ENVELOPES), async (doc) => {
    result.scanned.legacy_envelopes += 1;
    const data = doc.data() as Record<string, unknown>;
    const provider = providerOf(data.action_type);
    const metadata = (data.metadata ?? {}) as Record<string, unknown>;
    const sha = typeof metadata.commit_sha === 'string' ? metadata.commit_sha.toLowerCase() : null;
    const actorId = typeof data.agent_id === 'string' ? data.agent_id : typeof data.user_id === 'string' ? data.user_id : null;
    if (provider === null || sha === null || !FULL_SHA_RE.test(sha) || actorId === null) return;
    // The envelope's priced row says whether it minted; an envelope without one never did.
    const row = await db.collection(PE_HISTORY).doc(doc.id).get();
    if (!row.exists || !mintedRow(row.data())) { result.not_minted += 1; return; }
    await seed({ sha, peId: doc.id, provider, actorId, repo: typeof metadata.repo === 'string' ? metadata.repo : '' });
  });
  await visitQueryDocuments(db.collection(FORGE_COMMIT_CONFIRMATIONS_COLLECTION), async (doc) => {
    result.scanned.held_confirmations += 1;
    const data = doc.data() as Record<string, unknown>;
    const provider = data.provider === 'gitlab' || data.provider === 'bitbucket' ? data.provider : null;
    const sha = typeof data.commit_sha === 'string' ? data.commit_sha.toLowerCase() : null;
    if (provider === null || typeof data.pe_id !== 'string' || sha === null || !FULL_SHA_RE.test(sha)
      || typeof data.economic_actor_id !== 'string') return;
    // Confirmed (its signal sent) AND its own act minted: a refuted, still-held, or
    // confirmed-but-outranked PE is not a witness of the commit.
    const key = await db.collection(METER_ACT_KEYS_COLLECTION).doc(data.pe_id).get();
    if (data.corroboration_state !== 'emitted' || !key.exists || !mintedActKey(key.data() as Record<string, unknown>)) {
      result.not_minted += 1;
      return;
    }
    await seed({ sha, peId: data.pe_id, provider, actorId: data.economic_actor_id,
      repo: typeof data.project_path === 'string' ? data.project_path : '' });
  });
  return result;
}
