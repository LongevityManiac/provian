/**
 * Bitbucket webhook handler - pure module.
 *
 * The Bitbucket equivalent of github-webhook.ts / gitlab-webhook.ts. Receives
 * a Bitbucket webhook delivery, verifies the `X-Hub-Signature` HMAC over the
 * raw body, dedups, asks Bitbucket's own commit graph which commits the push
 * introduced (reachable from the pushed tip and from none of the heads the relay
 * recorded for the repository: bitbucket-ref-heads.ts), submits one PE per
 * introduced commit via the standard relay path, and triggers cross-witness
 * corroboration via CorroborationManager. A repository with no recorded heads,
 * or a question Bitbucket cannot answer now, keeps the push as a range the
 * hourly sweep reads later (forge-push-ranges.ts); nothing mints until then.
 *
 * **Auth model:** Bitbucket signs each delivery with HMAC-SHA256 over the raw
 * body keyed by the per-webhook secret, sent as `X-Hub-Signature: sha256=<hex>`
 * (same scheme as GitHub, different header name). So verification is identical
 * to github-webhook.ts `verifyGitHubSignature` - an HMAC compare over rawBody,
 * BEFORE the body is parsed. (GitLab differs: verbatim-token compare, no HMAC.)
 *
 * **Attribution:** Bitbucket has no installation_id. The user links a repo to
 * their wallet via the bitbucket/installs route, proving control of its path
 * (`workspace/repo`); the service_installs row is keyed by that proven path and
 * records the repository UUID named at registration. A delivery resolves by
 * its `repository.full_name` and must carry the recorded UUID. Delivery dedup
 * uses `X-Request-UUID`.
 *
 * **Scope:** Bitbucket **Cloud** event shapes (`repo:push`,
 * `pullrequest:fulfilled`). Data Center keys (`repo:refs_changed`, `pr:merged`)
 * have a different payload and are a tracked follow-up; unrecognized shapes are
 * acknowledged 200 (so Bitbucket stops retrying) but produce no PE.
 *
 * Order of operations is security-critical and matches the GitHub/GitLab
 * handlers:
 *   1. Config gate (503).
 *   2. Signature verify over rawBody, constant-time, BEFORE parse (401).
 *   3. Parse.
 *   4. Required headers + repository.
 *   5. Install lookup (404 / 410).
 *   6. Dedup (200 idempotent).
 *   7. Synthesize-or-drop (200 no-op on insufficient payload).
 *   8. PE submission via generatePE.
 *   9. Cross-witness corroboration via emitBackendCorroboration.
 *
 * **Provider confirmation.** The per-install secret is held by the registrant,
 * so a delivery is the registrant's own claim. Before submitting, the relay asks
 * api.bitbucket.org whether the commit the PE names exists in the registered
 * repository (forge-commit-confirmation.ts). Confirmed: the PE mints as before.
 * Not confirmed (private repository without read access, an outage, or a commit
 * Bitbucket does not have): the PE records and is held at `pending_evidence`;
 * the pending-evidence resolver asks again hourly and releases the sealed value
 * only on a successful confirmation. Corroboration of other PEs is emitted only
 * for a confirmed commit, and the parent-commit origin is left out (it is not
 * confirmed). A second delivery that would record a PE for the same event and
 * commit of the same repository (a replay under a fresh delivery id) is
 * acknowledged and records nothing.
 */

import { Timestamp } from 'firebase-admin/firestore';
import crypto from 'crypto';
import type { AgentBankDeps } from '../agent-bank/types';
import { generatePE } from '../agent-bank/pe-utils';
import type { InputOrigin } from '../provenance/input-origins';
import { resolvableOrigin, forgeWebhookWitness, mergeInputOrigins } from '../provenance/origin-capture';
import { emitBackendCorroboration } from '../corroboration/CorroborationManager';
import * as forgeConfirmation from './forge-commit-confirmation';
import {
  getProvenServiceInstallByProjectPath,
  getServiceInstallByInstallationId,
  installControlProven,
  installForgeAccountScope,
  installProjectPathMatches,
  isUsableInstallationId,
  type ServiceInstallDocument,
} from './service-installs';
import { normalizeProjectPath } from './forge-deploy-key';
import type { BitbucketAppConfig } from './bitbucket-app-config';
import { commitWitnessedForAnotherActor, findPEsByCommitSha, findCommitOriginsBySha } from './pe-lookup';
import {
  attributionMetadata,
  extractBitbucketAuthorKeyCandidates,
  extractBitbucketCommitAuthorKeyCandidates,
  resolveForgeAttribution,
} from '../agent-attribution/author-mappings';
import { claimForgeCommit, deliveryHolderKey, forgeCommitHeldByOther, recordForgeCommitPe } from './forge-commit-ledger';
import {
  bitbucketCommitParents,
  bitbucketRecordFull,
  bitbucketReplacementHeads,
  readBitbucketRefHeads,
  recordBitbucketPushedHeads,
} from './bitbucket-ref-heads';
import {
  holdForgePushRange,
  type ForgePushRangeRecord,
  type ForgePushRangeStep,
} from './forge-push-ranges';

const PROVIDER = 'bitbucket' as const;
const DELIVERIES_COLLECTION = 'witness_webhook_deliveries';
const DELIVERY_DEDUP_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days, matches GitHub/GitLab.

// Bitbucket Cloud event key (`X-Event-Key`) → action type. Anything else is
// acknowledged 200 (so Bitbucket stops retrying) but produces no PE.
const EVENT_KEY_TO_ACTION_TYPE: Record<string, string> = {
  'repo:push': 'service:bitbucket_push',
  'pullrequest:fulfilled': 'service:bitbucket_pr_merged',
};

export interface BitbucketWebhookResult {
  status: 200 | 400 | 401 | 403 | 404 | 410 | 503;
  body: Record<string, unknown>;
}

export interface BitbucketWebhookInput {
  /** Raw request body (UTF-8). Signed bytes - parsed only after signature verification. */
  rawBody: string;
  /** Header value `X-Hub-Signature` - `sha256=<hex>` HMAC over rawBody. */
  signatureHeader: string | undefined;
  /** Header value `X-Event-Key` (e.g. "repo:push", "pullrequest:fulfilled"). */
  eventKey: string | undefined;
  /** Header value `X-Request-UUID` - unique per delivery, used for dedup. */
  deliveryId: string | undefined;
  /** Loaded config. Pass-through so the handler is pure. */
  config: BitbucketAppConfig;
}

// -----------------------------------------------------------------------------
// Signature verification (constant-time HMAC over rawBody)
// -----------------------------------------------------------------------------

/**
 * Verify Bitbucket's `X-Hub-Signature` header against the raw body using the
 * app-wide webhook secret. Constant-time compare via `crypto.timingSafeEqual`
 * after length-matching. Identical scheme to github-webhook.ts
 * `verifyGitHubSignature`; the only difference is the header name at the call
 * site. Returns false (NOT throws) for every failure mode; caller maps to 401.
 */
export function verifyBitbucketSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  webhookSecret: string,
): boolean {
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  if (!signatureHeader.startsWith('sha256=')) return false;

  const provided = signatureHeader.slice('sha256='.length);
  if (!/^[0-9a-fA-F]+$/.test(provided)) return false;

  const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');

  // Length-check before timingSafeEqual (it throws on length mismatch); both
  // halves of the conditional return false uniformly.
  if (provided.length !== expected.length) return false;

  try {
    return crypto.timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

// -----------------------------------------------------------------------------
// Repository / UUID helpers
// -----------------------------------------------------------------------------

/**
 * Normalize a Bitbucket repository UUID for use as the install key: strip the
 * surrounding braces Bitbucket wraps it in (`{...}`) and lowercase it. Applied
 * consistently at both the install-registration site (route) and the inbound
 * delivery site (here) so the Firestore doc id matches.
 */
export function normalizeRepoUuid(raw: string): string {
  return raw.replace(/^\{/, '').replace(/\}$/, '').toLowerCase();
}

function getRepository(
  payload: Record<string, unknown>,
): { uuid: string; fullName: string } | null {
  const repo = payload.repository as Record<string, unknown> | undefined;
  if (!repo) return null;
  const uuidRaw = typeof repo.uuid === 'string' ? repo.uuid : null;
  const fullName = typeof repo.full_name === 'string' ? repo.full_name : null;
  if (!uuidRaw || !fullName) return null;
  return { uuid: normalizeRepoUuid(uuidRaw), fullName };
}

// -----------------------------------------------------------------------------
// Synthesizer
// -----------------------------------------------------------------------------

export interface SynthesizedEvent {
  actionType: string;
  description: string;
  commitSha: string;
  metadata: Record<string, unknown>;
  /** Prompt 2: resolvable origins (repo, parent commit) witnessed by the
   * HMAC-verified webhook (forge_webhook). */
  input_origins?: InputOrigin[];
  /** The parent commit the delivery names (the branch change's `old` target), when it names one. */
  parentSha?: string;
}

export function synthesizeFromBitbucketPayload(
  eventKey: string,
  payload: Record<string, unknown>,
): SynthesizedEvent | null {
  const actionType = EVENT_KEY_TO_ACTION_TYPE[eventKey];
  if (!actionType) return null;
  if (eventKey === 'repo:push') return synthesizePush(payload);
  if (eventKey === 'pullrequest:fulfilled') return synthesizePrMerged(payload);
  return null;
}

/** Bitbucket lists at most this many commits per branch change in one push delivery. */
export const BITBUCKET_CHANGE_COMMIT_LIST_MAX = 5;

/** One commit a Bitbucket push names, with the commit object its author is read from. */
export interface BitbucketPushCommitEvent extends SynthesizedEvent {
  readonly commit: Record<string, unknown>;
}

/** One branch update of a push: the range it moved, and whether the delivery lists all of it. */
export interface BitbucketBranchRange {
  readonly branch: string;
  readonly oldSha: string | null;
  readonly newSha: string;
  readonly truncated: boolean;
}

export interface BitbucketPushCommits {
  readonly events: readonly BitbucketPushCommitEvent[];
  readonly ranges: readonly BitbucketBranchRange[];
}

function fullSha(value: unknown): string | null {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) && !/^0+$/.test(value)
    ? value.toLowerCase() : null;
}

/** The witness of one commit a Bitbucket push names. */
export function bitbucketCommitEvent(
  repo: { uuid: string; fullName: string },
  branch: string,
  newSha: string,
  commit: Record<string, unknown>,
): BitbucketPushCommitEvent | null {
  const sha = fullSha(commit.hash);
  if (sha === null) return null;
  const description = `push ${sha.slice(0, 8)} to ${repo.fullName}/${branch}`;
  // Prompt 2 — the repository as a resolvable origin, forge_webhook witness.
  const bbWitness = forgeWebhookWitness(`bitbucket:${repo.uuid ?? repo.fullName}`);
  return {
    actionType: 'service:bitbucket_push',
    description,
    commitSha: sha,
    commit,
    input_origins: [resolvableOrigin(`repo:${repo.fullName}`, bbWitness)],
    metadata: {
      commit_sha: sha,
      repo: repo.fullName,
      repo_uuid: repo.uuid,
      branch,
      push_head_sha: newSha,
      // Bitbucket's push payload does not enumerate per-file changes; null by design.
      files_changed: null,
      synthesized_description: description,
    },
  };
}

/**
 * Every commit a Bitbucket push delivery lists, across EVERY branch it updates,
 * each as its own witness. A branch's tip is never a stand-in for work: a change
 * that lists no commit (a branch created at, or moved onto, existing work)
 * introduces nothing. Bitbucket may list commits that were already in the
 * repository; each commit is confirmed on its own (made after the install's
 * registration, authored by the attributed person) and recorded only when no
 * other witness holds it. Null when the delivery lacks the push structure.
 */
export function synthesizeBitbucketPushCommits(payload: Record<string, unknown>): BitbucketPushCommits | null {
  const repo = getRepository(payload);
  const push = payload.push as Record<string, unknown> | undefined;
  const changes = push && Array.isArray(push.changes) ? push.changes : null;
  if (!repo || !changes) return null;
  const events: BitbucketPushCommitEvent[] = [];
  const ranges: BitbucketBranchRange[] = [];
  for (const ch of changes) {
    const c = (ch ?? {}) as Record<string, unknown>;
    // Branch/tag deletions have `closed: true` / `new: null`: nothing was authored.
    if (c.closed === true) continue;
    const next = c.new as Record<string, unknown> | undefined;
    if (!next || next.type !== 'branch') continue;
    const newSha = fullSha((next.target as Record<string, unknown> | undefined)?.hash);
    const name = typeof next.name === 'string' ? next.name : null;
    if (!newSha || !name) continue;
    const old = c.old as Record<string, unknown> | undefined;
    const oldSha = fullSha((old?.target as Record<string, unknown> | undefined)?.hash);
    const commits = Array.isArray(c.commits) ? c.commits : [];
    const tip = (next.target ?? {}) as Record<string, unknown>;
    ranges.push({ branch: name, oldSha, newSha, truncated: c.truncated === true });
    for (const raw of commits) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const listed = raw as Record<string, unknown>;
      // The tip, when the change lists it, is described in full by the change's own
      // `new.target` (Bitbucket's commit object for it); a listed entry fills in from it.
      const commit = fullSha(listed.hash) === newSha && listed.author === undefined && tip.author !== undefined
        ? { ...listed, author: tip.author }
        : listed;
      const event = bitbucketCommitEvent(repo, name, newSha, commit);
      if (event && !events.some((e) => e.commitSha === event.commitSha)) events.push(event);
    }
  }
  if (ranges.length === 0) return null;
  return { events, ranges };
}

/** The first branch's newest listed commit (compatibility view of a push), or null. */
function synthesizePush(payload: Record<string, unknown>): SynthesizedEvent | null {
  const push = synthesizeBitbucketPushCommits(payload);
  return push?.events[0] ?? null;
}

function synthesizePrMerged(payload: Record<string, unknown>): SynthesizedEvent | null {
  const repo = getRepository(payload);
  const pr = payload.pullrequest as Record<string, unknown> | undefined;
  if (!repo || !pr) return null;
  // pullrequest:fulfilled fires only on merge, but double-check the state so a
  // mis-routed delivery can't synthesize a merge that didn't happen.
  if (typeof pr.state === 'string' && pr.state !== 'MERGED') return null;

  const mergeCommit = pr.merge_commit as Record<string, unknown> | undefined;
  const mergeSha =
    mergeCommit && typeof mergeCommit.hash === 'string' ? mergeCommit.hash : null;
  const id = typeof pr.id === 'number' ? pr.id : null;
  const dest = pr.destination as Record<string, unknown> | undefined;
  const destBranch = dest && (dest.branch as Record<string, unknown> | undefined);
  const targetBranch =
    destBranch && typeof destBranch.name === 'string' ? destBranch.name : null;

  if (!mergeSha || id == null || !targetBranch) return null;

  const shortSha = mergeSha.slice(0, 8);
  const description =
    `PR #${id} merged ${shortSha} into ${repo.fullName}/${targetBranch}`;

  return {
    actionType: 'service:bitbucket_pr_merged',
    description,
    commitSha: mergeSha,
    metadata: {
      commit_sha: mergeSha,
      repo: repo.fullName,
      repo_uuid: repo.uuid,
      branch: targetBranch,
      pr_id: id,
      synthesized_description: description,
    },
  };
}

// -----------------------------------------------------------------------------
// Delivery-level dedup
// -----------------------------------------------------------------------------

export async function checkAndMarkDelivery(
  deps: { db: AgentBankDeps['db'] },
  key: { userId: string; provider: 'bitbucket'; deliveryId: string },
): Promise<boolean> {
  const docId = `${key.provider}_${key.userId}_${key.deliveryId}`;
  const ref = deps.db.collection(DELIVERIES_COLLECTION).doc(docId);
  return await deps.db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    if (snap.exists) return true;
    const now = Date.now();
    tx.set(ref, {
      provider: key.provider,
      user_id: key.userId,
      delivery_id: key.deliveryId,
      processed_at: now,
      expires_at: now + DELIVERY_DEDUP_TTL_MS,
      // Firestore TTL deletes only on a Timestamp field: the numeric `expires_at` above never
      // expired (its policy matched a number). `expire_at` is what the TTL policy targets.
      expire_at: Timestamp.fromMillis(now + DELIVERY_DEDUP_TTL_MS),
    });
    return false;
  });
}

/**
 * Event-level dedup: one record per (repository, event, commit). The delivery
 * id is not covered by the signature, so a captured delivery could be replayed
 * under a fresh id; this makes the replay a no-op whatever id it carries. Kept
 * without expiry, like the commit itself.
 */
export async function checkAndMarkCommitEvent(
  deps: { db: AgentBankDeps['db'] },
  key: { provider: 'bitbucket'; installationId: string; eventType: string; commitSha: string },
): Promise<boolean> {
  const digest = crypto.createHash('sha256')
    .update(`${key.provider}\0${key.installationId}\0${key.eventType}\0${key.commitSha.toLowerCase()}`, 'utf8')
    .digest('hex');
  const ref = deps.db.collection(DELIVERIES_COLLECTION).doc(`${key.provider}_event_${digest}`);
  return await deps.db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    if (snap.exists) return true;
    tx.set(ref, {
      provider: key.provider,
      kind: 'commit_event',
      installation_id: key.installationId,
      event_type: key.eventType,
      processed_at: Date.now(),
    });
    return false;
  });
}

// -----------------------------------------------------------------------------
// The handler
// -----------------------------------------------------------------------------

export async function handleBitbucketWebhook(
  deps: AgentBankDeps,
  input: BitbucketWebhookInput,
): Promise<BitbucketWebhookResult> {
  // (1) Config gate
  if (!input.config.enabled || !input.config.webhookSecret) {
    return { status: 503, body: { error: 'bitbucket_webhook_not_configured' } };
  }

  // (2) Parse. B2 (, per-install secrets) inverted the old
  // verify-before-parse order OF NECESSITY: the HMAC key a delivery must
  // match is the INSTALL's own, and the install key (repo uuid) lives in the
  // body. Bounded JSON.parse (express's global body limit), field reads
  // only; nothing else happens before a signature verifies — see (4).
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(input.rawBody);
  } catch {
    return { status: 400, body: { error: 'invalid_json' } };
  }
  if (!payload || typeof payload !== 'object') {
    return { status: 400, body: { error: 'invalid_payload_shape' } };
  }

  // (3) Required headers + repository (Bitbucket's per-user install key).
  if (!input.eventKey || !input.deliveryId) {
    return { status: 400, body: { error: 'missing_required_headers' } };
  }
  const repo = getRepository(payload);
  if (!repo) {
    return { status: 400, body: { error: 'missing_repository' } };
  }

  // (4) Install lookup, then VERIFY — the invariants, enumeration-safe
  // (mirrors gitlab-webhook.ts): per-install secret verifies ONLY its own
  // install; a secret-less row verifies against the app-wide secret and is
  // then refused for want of a control proof until re-registered;
  // an unregistered repo uuid answers 401 unless the app-wide (operator)
  // secret signed the delivery, so probes cannot enumerate registrations;
  // revocation (410) is disclosed only after a successful verify.
  // A proven registration is found by the path the forge delivered (the
  // proven path holds the project, never the claimed id); a row keyed only by
  // the id is an earlier registration, found so it can be told to register
  // again, and authenticates nothing.
  const deliveredPath = normalizeProjectPath(PROVIDER, repo.fullName);
  const provenInstall = deliveredPath === null
    ? null
    : await getProvenServiceInstallByProjectPath(deps.db, PROVIDER, deliveredPath);
  const install: ServiceInstallDocument | null = provenInstall
    ?? await getServiceInstallByInstallationId(deps.db, PROVIDER, repo.uuid);
  if (!install) {
    if (!verifyBitbucketSignature(input.rawBody, input.signatureHeader, input.config.webhookSecret)) {
      return { status: 401, body: { error: 'invalid_signature' } };
    }
    return { status: 404, body: { error: 'install_not_found' } };
  }
  const perInstallSecret = typeof install.webhook_secret === 'string' && install.webhook_secret.length > 0
    ? install.webhook_secret
    : null;
  const verified = perInstallSecret !== null
    ? verifyBitbucketSignature(input.rawBody, input.signatureHeader, perInstallSecret)
    : verifyBitbucketSignature(input.rawBody, input.signatureHeader, input.config.webhookSecret);
  if (!verified) {
    return { status: 401, body: { error: 'invalid_signature' } };
  }
  if (install.revoked_at !== null) {
    return { status: 410, body: { error: 'install_revoked' } };
  }
  // A registration that never proved control of the project authenticates no
  // PE, however its secret verified. It stays on record and starts working
  // again when the project is registered with proof. Checked before dedup so
  // the forge's redelivery after re-registration is still processed.
  if (provenInstall === null || !installControlProven(install)) {
    return { status: 403, body: { error: 'control_proof_required' } };
  }
  // The id the forge delivered must be the one recorded at registration: a
  // proven path never vouches for a delivery naming another project's id.
  if (install.installation_id !== repo.uuid) {
    return { status: 403, body: { error: 'project_id_mismatch' } };
  }
  // The forge sends the repository id and its path together. A delivery for this
  // install whose path is not the one the registration proved (a renamed
  // repository included) is refused until the repository is registered again.
  if (!installProjectPathMatches(install, repo.fullName)) {
    return { status: 403, body: { error: 'project_path_mismatch' } };
  }
  // The delivery id becomes part of a document id; one that is not a plain
  // token identifies nothing.
  if (!isUsableInstallationId(input.deliveryId)) {
    return { status: 400, body: { error: 'invalid_delivery_id' } };
  }

  // (6) Dedup BEFORE synthesize / submit.
  const alreadySeen = await checkAndMarkDelivery(deps, {
    userId: install.user_id,
    provider: PROVIDER,
    deliveryId: input.deliveryId,
  });
  if (alreadySeen) {
    return { status: 200, body: { idempotent: true } };
  }

  // (7) Synthesize or drop. A push is one witness PER COMMIT, across every branch it updates.
  const pushCommits = input.eventKey === 'repo:push' ? synthesizeBitbucketPushCommits(payload) : null;
  const single = input.eventKey === 'repo:push' ? null : synthesizeFromBitbucketPayload(input.eventKey, payload);
  if (pushCommits === null && single === null) {
    console.warn('[BitbucketWebhook] dropped_unsynthesizable', {
      event_key: input.eventKey,
      delivery_id: input.deliveryId,
      repo_uuid: repo.uuid,
    });
    return { status: 200, body: { dropped: true, reason: 'unsynthesizable_or_unsupported_event' } };
  }

  const context: BitbucketDeliveryContext = {
    deps, install, repoUuid: repo.uuid, deliveredPath: deliveredPath as string,
    eventKey: input.eventKey, deliveryId: input.deliveryId, payload,
  };

  if (pushCommits !== null) {
    // What the push introduced is Bitbucket's own commit graph asked against the
    // heads the RELAY recorded for this repository (bitbucket-ref-heads.ts), never
    // the delivery's word: its `old` tips only add exclusions. A repository with no
    // recorded heads yet, an unanswered or bounded question: the range is kept and
    // read later (forge-push-ranges.ts), never cut short, never minted unasked.
    const recordedHeads = await readBitbucketRefHeads(deps.db, deliveredPath as string, repo.uuid);
    // A repository earns from pushes only once the relay holds its heads snapshot
    // (taken at registration, or when a read token is given). Until then a push is
    // not accepted as earning: there is nothing to tell its new work from old.
    if (recordedHeads === null) {
      console.warn('[BitbucketWebhook] push before the repository\'s heads snapshot', {
        delivery_id: input.deliveryId, repo_uuid: repo.uuid,
      });
      return { status: 200, body: { dropped: true, reason: 'ref_snapshot_missing' } };
    }
    const oldShas = pushCommits.ranges.flatMap((range) => (range.oldSha === null ? [] : [range.oldSha]));
    const excludeShas = [...new Set([...(recordedHeads?.heads ?? []), ...oldShas])];
    const tally = newRangeTally();
    for (const range of pushCommits.ranges) {
      const hold = (reason: string, exclusions: readonly string[], headsRecorded: boolean, resume: string | null) => holdForgePushRange(deps.db, {
        provider: PROVIDER, installation_id: repo.uuid, project_path: deliveredPath as string, install_user_id: install.user_id,
        delivery_id: input.deliveryId as string, branch: range.branch, tip_sha: range.newSha,
        exclude_shas: exclusions, heads_recorded: headsRecorded, resume,
        pusher: bitbucketRangePusher(payload.actor), received_at_ms: Date.now(), reason,
      });
      const step = await readBitbucketRange(context, { branch: range.branch, tip: range.newSha, excludeShas, resume: null }, tally);
      if (step.kind === 'progress') await hold('bounded_read', excludeShas, true, step.resume);
      else if (step.kind === 'retry') await hold(step.reason, step.excludeShas ?? excludeShas, true, null);
      if (step.kind === 'progress' || step.kind === 'retry') tally.held += 1;
    }
    const recorded = tally.recorded;
    if (recorded.length === 0) {
      if (tally.held > 0) return { status: 200, body: { held: true, reason: 'push_range_held' } };
      // Every commit this delivery names was recorded by an earlier delivery of the
      // same event: a replay under a fresh delivery id, acknowledged, recording nothing.
      if (tally.seen.size > 0 && tally.replayed === tally.seen.size) {
        return { status: 200, body: { idempotent: true, reason: 'commit_event_already_recorded' } };
      }
      return {
        status: 200,
        body: { dropped: true, reason: tally.seen.size === 0 ? 'no_commit_introduced_by_push'
          : tally.alreadyWitnessed > 0 ? 'commit_already_witnessed' : 'unmapped_author' },
      };
    }
    const last = recorded[recorded.length - 1];
    return {
      status: 200,
      body: { pe_id: last.pe_id, provider_confirmation: last.provider_confirmation, commits: recorded, ...(tally.held > 0 ? { held: true } : {}) },
    };
  }

  const synthesized = single as SynthesizedEvent;
  const mergeNumber = forgeConfirmation.isForgeMergeActionType(synthesized.actionType)
    && typeof synthesized.metadata.pr_id === 'number' ? synthesized.metadata.pr_id as number : null;
  const outcome = await recordBitbucketWitness(context, synthesized,
    extractBitbucketAuthorKeyCandidates({ pullrequest: payload.pullrequest }, synthesized.commitSha), mergeNumber);
  if (outcome.kind === 'recorded') {
    return { status: 200, body: { pe_id: outcome.peId, pe_hash: outcome.peHash, provider_confirmation: outcome.confirmation } };
  }
  if (outcome.kind === 'replayed') return { status: 200, body: { idempotent: true, reason: 'commit_event_already_recorded' } };
  if (outcome.kind === 'already_witnessed') return { status: 200, body: { dropped: true, reason: 'commit_already_witnessed' } };
  return { status: 200, body: { dropped: true, reason: 'unmapped_author' } };
}

/** What one push delivery (or one held range) recorded, across all its branches. */
interface RangeTally {
  readonly recorded: Array<{ commit_sha: string; pe_id: string; provider_confirmation: string }>;
  readonly seen: Set<string>;
  alreadyWitnessed: number;
  replayed: number;
  held: number;
}

function newRangeTally(): RangeTally {
  return { recorded: [], seen: new Set(), alreadyWitnessed: 0, replayed: 0, held: 0 };
}

/** The delivery's actor, kept with a held range exactly as intake reads it (a person account, or no one). */
function bitbucketRangePusher(actor: unknown): ForgePushRangeRecord['pusher'] {
  const a = (actor ?? {}) as Record<string, unknown>;
  const field = (x: unknown): string | null => (typeof x === 'string' && x.length <= 256 ? x : null);
  return { type: field(a.type), account_id: field(a.account_id), uuid: field(a.uuid), nickname: field(a.nickname) };
}

/** How many calls one read may spend finding heads Bitbucket no longer has (it resumes on the next read). */
const MISSING_HEAD_CALLS_PER_READ = 40;

/**
 * The heads among `exclusions` Bitbucket no longer has, found by halving: a set it
 * has every one of answers in one call, a set with a gone head is split. Bounded
 * per read; what it found is kept (the record drops those heads), so a later read
 * goes on from there and any number of heads is handled.
 */
async function findMissingHeads(
  repoRef: forgeConfirmation.ForgeRepoRef,
  tip: string,
  exclusions: readonly string[],
  token: string | null,
): Promise<{ missing: string[]; finished: boolean }> {
  const missing: string[] = [];
  const stack: string[][] = [[...exclusions]];
  let calls = 0;
  while (stack.length > 0) {
    const set = stack.pop() as string[];
    if (set.length === 0) continue;
    if (calls >= MISSING_HEAD_CALLS_PER_READ) return { missing, finished: false };
    calls += 1;
    const present = await forgeConfirmation.bitbucketExclusionsExist(repoRef, tip, set, token);
    if (present === null) return { missing, finished: false };
    if (present) continue;
    if (set.length === 1) missing.push(set[0]);
    else stack.push(set.slice(0, Math.ceil(set.length / 2)), set.slice(Math.ceil(set.length / 2)));
  }
  return { missing, finished: true };
}

/**
 * Ask Bitbucket which commits the push to `tip` introduced, measured against
 * `excludeShas`, and record each (once across the delivery). A head Bitbucket no
 * longer has (garbage-collected after a force push) makes the whole question a
 * 404: such heads are found, replaced by the heads they covered (never by
 * nothing), and the question asked again; a tip Bitbucket does not have
 * introduces nothing.
 */
async function readBitbucketRange(
  context: BitbucketDeliveryContext,
  query: { readonly branch: string; readonly tip: string; readonly excludeShas: readonly string[]; readonly resume: string | null },
  tally: RangeTally,
): Promise<ForgePushRangeStep> {
  const { deps, install, repoUuid, deliveredPath } = context;
  // A record that can take no more heads could not remember this tip: hold (fail closed).
  const current = await readBitbucketRefHeads(deps.db, deliveredPath, repoUuid);
  if (current !== null && bitbucketRecordFull(current)) return { kind: 'retry', reason: 'ref_record_full' };
  const repoRef = { provider: PROVIDER, installationId: repoUuid, projectPath: deliveredPath };
  const token = forgeConfirmation.installReadToken(install);
  let exclusions = [...new Set(query.excludeShas.map((x) => x.toLowerCase()))];
  let listed = await forgeConfirmation.fetchBitbucketIntroducedCommits(repoRef,
    { newSha: query.tip, excludeShas: exclusions, startUrl: query.resume }, token);
  for (let round = 0; listed.status === 'unavailable' && listed.notFound === true; round += 1) {
    if (round === 0) {
      const tipExists = await forgeConfirmation.bitbucketCommitExists(repoRef, query.tip, token);
      if (tipExists === false) return { kind: 'done', recorded: 0 };
      if (tipExists === null) return { kind: 'retry', reason: 'push_range_reference_unknown', excludeShas: exclusions };
    }
    const found = await findMissingHeads(repoRef, query.tip, exclusions, token);
    if (found.missing.length > 0) {
      // The heads standing in for them are read from the record as it was, then the
      // record drops them too, so every later question starts from what still exists.
      const before = await readBitbucketRefHeads(deps.db, deliveredPath, repoUuid);
      const replacements = before === null ? [] : bitbucketReplacementHeads(before, found.missing);
      await recordBitbucketPushedHeads(deps.db, { projectPath: deliveredPath, repoUuid, missing: found.missing });
      const gone = new Set(found.missing);
      exclusions = [...new Set([
        ...exclusions.filter((head) => !gone.has(head)),
        ...replacements.filter((head) => !gone.has(head)),
      ])];
    }
    if (!found.finished || found.missing.length === 0 || round >= 3) {
      return { kind: 'retry', reason: found.finished ? 'push_range_reference_not_found' : 'recorded_head_check_in_progress', excludeShas: exclusions };
    }
    listed = await forgeConfirmation.fetchBitbucketIntroducedCommits(repoRef,
      { newSha: query.tip, excludeShas: exclusions, startUrl: query.resume }, token);
  }
  if (listed.status !== 'listed') {
    if (listed.reason === 'push_range_reference_invalid') return { kind: 'abandon', reason: listed.reason };
    return { kind: 'retry', reason: listed.reason, excludeShas: exclusions };
  }
  const repo = { uuid: repoUuid, fullName: deliveredPath };
  const ancestors: string[] = [];
  let recordedHere = 0;
  for (const commit of listed.commits) {
    ancestors.push(...bitbucketCommitParents(commit.body));
    if (tally.seen.has(commit.sha)) continue;
    tally.seen.add(commit.sha);
    const event = bitbucketCommitEvent(repo, query.branch, query.tip, commit.body);
    if (event === null) continue;
    const outcome = await recordBitbucketWitness(context, event,
      extractBitbucketCommitAuthorKeyCandidates(event.commit, context.payload.actor), null);
    if (outcome.kind === 'recorded') {
      tally.recorded.push({ commit_sha: event.commitSha, pe_id: outcome.peId, provider_confirmation: outcome.confirmation });
      recordedHere += 1;
    }
    if (outcome.kind === 'already_witnessed') tally.alreadyWitnessed += 1;
    if (outcome.kind === 'replayed') tally.replayed += 1;
  }
  // The tip Bitbucket answered for is a head the relay has now seen: a later push
  // (or a replay of this one) is measured against it. The heads it descends from
  // are kept under it, and come back if it ever disappears.
  await recordBitbucketPushedHeads(deps.db, { projectPath: deliveredPath, repoUuid, tip: query.tip, ancestors });
  if (!listed.complete && typeof listed.next === 'string') return { kind: 'progress', recorded: recordedHere, resume: listed.next };
  return { kind: 'done', recorded: recordedHere };
}

/**
 * The hourly sweep's step for one held Bitbucket range: the same question intake
 * would have asked, with the exclusions as they stood when the delivery arrived.
 * A range held while the repository had no recorded heads is asked only against
 * a snapshot taken before the delivery arrived; otherwise it stays held.
 */
export async function expandHeldBitbucketRange(
  deps: AgentBankDeps,
  range: ForgePushRangeRecord,
): Promise<ForgePushRangeStep> {
  const install = await getProvenServiceInstallByProjectPath(deps.db, PROVIDER, range.project_path);
  if (install === null || install.revoked_at !== null || install.user_id !== range.install_user_id
    || install.installation_id !== range.installation_id || !installControlProven(install)) {
    return { kind: 'abandon', reason: 'install_changed' };
  }
  let excludeShas = [...range.exclude_shas];
  if (!range.heads_recorded) {
    // A push that arrived while the repository had no snapshot can be measured only
    // against one taken before it arrived. Otherwise it is closed for good: what it
    // introduced can no longer be told apart from what the repository already had.
    const heads = await readBitbucketRefHeads(deps.db, range.project_path, range.installation_id);
    if (heads === null) return { kind: 'abandon', reason: 'push_predates_snapshot' };
    if (heads.snapshot_at_ms > range.received_at_ms) return { kind: 'abandon', reason: 'push_predates_snapshot' };
    excludeShas = [...new Set([...excludeShas, ...heads.snapshot_heads])];
  }
  const context: BitbucketDeliveryContext = {
    deps, install, repoUuid: range.installation_id, deliveredPath: range.project_path,
    eventKey: 'repo:push', deliveryId: range.delivery_id, payload: { actor: range.pusher },
  };
  const step = await readBitbucketRange(context,
    { branch: range.branch, tip: range.tip_sha, excludeShas, resume: range.resume }, newRangeTally());
  return step.kind === 'retry'
    ? { ...step, excludeShas: step.excludeShas ?? excludeShas, headsRecorded: true }
    : step;
}

interface BitbucketDeliveryContext {
  readonly deps: AgentBankDeps;
  readonly install: ServiceInstallDocument;
  readonly repoUuid: string;
  readonly deliveredPath: string;
  readonly eventKey: string;
  readonly deliveryId: string;
  readonly payload: Record<string, unknown>;
}

type BitbucketWitnessOutcome =
  | { readonly kind: 'recorded'; readonly peId: string; readonly peHash: string | undefined; readonly confirmation: 'confirmed' | 'pending' }
  | { readonly kind: 'already_witnessed' }
  | { readonly kind: 'replayed' }
  | { readonly kind: 'unmapped' };

/**
 * Attribute, confirm and record ONE commit (a pushed commit or a merge). The
 * commit records only when Bitbucket confirms it exists in this repository,
 * that its author (or, for a shared vendor author, the delivery's person
 * actor) is the attributed actor (a push commit is always one Bitbucket's graph
 * listed as introduced); and only when no other witness holds the commit already.
 */
async function recordBitbucketWitness(
  context: BitbucketDeliveryContext,
  synthesized: SynthesizedEvent,
  candidates: ReturnType<typeof extractBitbucketAuthorKeyCandidates>,
  /** A merge's pull request; null for a push commit (always one Bitbucket's graph listed as introduced). */
  mergeNumber: number | null,
): Promise<BitbucketWitnessOutcome> {
  const { deps, install, repoUuid, deliveredPath } = context;
  const scope = installForgeAccountScope(install) as string;
  // (8) Attribution: a proven mapping under this repository's scope, or the
  // install owner's own proven Bitbucket identity.
  const attribution = await resolveForgeAttribution(deps.db, {
    provider: PROVIDER,
    forgeAccountId: scope,
    sourceOwnerWalletId: install.user_id,
    candidates,
  });
  const targetWalletId = attribution?.agentWalletId ?? install.user_id;
  const targetAgentId = attribution?.agentId ?? targetWalletId;
  const holderKey = deliveryHolderKey(PROVIDER, context.deliveryId, synthesized.commitSha);

  if (attribution) {
    // (8b) Replay guard: once per event and commit of this repository, whatever
    // delivery id it arrives under (the id is not covered by the signature).
    const commitEventSeen = await checkAndMarkCommitEvent(deps, {
      provider: PROVIDER,
      installationId: repoUuid,
      eventType: context.eventKey,
      commitSha: synthesized.commitSha,
    });
    if (commitEventSeen) return { kind: 'replayed' };
  }
  // ...and a commit another actor's witness (a device, or any forge) already
  // recorded is that actor's: it never mints a second time for someone else.
  const heldElsewhere = attribution !== null
    && (await forgeCommitHeldByOther(deps.db, synthesized.commitSha, holderKey)
      || await commitWitnessedForAnotherActor(deps.db, synthesized.commitSha, targetAgentId));

  // The prior PEs this delivery could corroborate, scoped to the owner this
  // delivery attributes the commit to, compared in the AGENT-ID namespace.
  const corroborationTargets = (await findPEsByCommitSha(deps.db, synthesized.commitSha, PROVIDER))
    .filter((match) => !!match.hash && match.userId === targetAgentId);

  const willRecord = attribution !== null && !heldElsewhere;
  const receivedAtMs = Date.now();
  // Bitbucket's API records no pusher: for a vendor-authored commit, the person
  // the signed delivery names as its actor is credited once Bitbucket confirms
  // the commit is in this repository.
  const deliveredPusher = mergeNumber === null ? forgeConfirmation.bitbucketDeliveredPusher(context.payload.actor) : null;
  // (8c) Provider confirmation, asked only when something depends on the answer.
  // The parent commit is not asked about: Bitbucket's unauthenticated allowance is small.
  const confirmation = willRecord || corroborationTargets.length > 0
    ? await forgeConfirmation.confirmForgeCommits(
      { provider: PROVIDER, installationId: repoUuid, projectPath: deliveredPath },
      {
        required: [synthesized.commitSha],
        author: forgeConfirmation.attributedAuthorshipCheck(deps.db, {
          provider: PROVIDER,
          forgeAccountId: scope,
          sourceOwnerWalletId: install.user_id,
          expectedActorId: targetAgentId,
          subject: mergeNumber !== null
            ? { kind: 'merge', number: mergeNumber }
            : {
              kind: 'push', receivedAtMs, deliveredPusher, introducedByPush: true,
            },
          requireAttribution: willRecord,
        }),
      },
      forgeConfirmation.installReadToken(install),
    )
    : null;
  const confirmed = confirmation !== null && confirmation.status === 'confirmed';

  let recordPE = willRecord;
  if (recordPE && confirmed) {
    const claim = await claimForgeCommit(deps.db, {
      commitSha: synthesized.commitSha, holderKey, provider: PROVIDER, repo: deliveredPath, actorId: targetAgentId,
    });
    if (claim === 'held_by_other') recordPE = false;
  }
  // Every commit the PE names is one Bitbucket confirmed: the parent-commit origin is dropped.
  const confirmedOrigins = (synthesized.input_origins ?? []).filter((origin) =>
    !origin.origin_identifier.startsWith('commit:'));

  // Prompt 2 — order-independence (device-first): union any prior same-commit
  // device origins into this forge PE's canonical origins. Best-effort, never blocks.
  let bbUnionedOrigins = confirmedOrigins;
  try {
    const prior = await findCommitOriginsBySha(deps.db, synthesized.commitSha);
    if (prior.length > 0) bbUnionedOrigins = mergeInputOrigins(confirmedOrigins, prior);
  } catch (err) {
    console.warn('[bitbucket-webhook] prior-commit origin union failed (non-blocking):', err);
  }

  const { peId, peHash } = recordPE ? await generatePE(deps, {
    walletId: targetWalletId,
    agentId: targetAgentId,
    actorAddress: attribution?.agentAddress ?? '',
    actionType: synthesized.actionType,
    input_origins: bbUnionedOrigins,
    // A per-install secret authenticates this delivery, but its holder could
    // name any repo or commit, so the secret alone witnesses nothing. Bitbucket's
    // own confirmation is what stamps the evidence verified. Without it the PE
    // seals `pending_evidence` bound to this commit, and mints only when the
    // resolver confirms it.
    durableViaOrdinaryIntake: true,
    // An unconfirmed commit is not a witness of anything yet: the PE takes no
    // (actor, commit) mint-once slot, reserves none, blocks none.
    ...(confirmed ? {} : { observedCanonicalEventId: synthesized.commitSha, commitClaimDeferred: true }),
    metadata: {
      ...synthesized.metadata,
      verified: confirmed,
      provider_confirmation: confirmed ? 'confirmed' : 'pending',
      delivery_id: context.deliveryId,
      installation_id: repoUuid,
      witness: 'bitbucket_webhook',
      attribution: attributionMetadata(PROVIDER, install.user_id, attribution),
    },
  }) : { peId: undefined, peHash: undefined };
  // The ledger entry this delivery holds names its PE (the same PE under any other key is the same holder).
  if (recordPE && confirmed && peId) await recordForgeCommitPe(deps.db, synthesized.commitSha, holderKey, peId);

  // An unconfirmed delivery that something depends on keeps a durable record of
  // what to ask Bitbucket later.
  if (!confirmed && (peId || corroborationTargets.length > 0)) {
    const recordedAtMs = Date.now();
    try {
      await forgeConfirmation.recordForgeCommitConfirmation(deps.db, {
        schema_version: 'forge-commit-confirmation/v1',
        pe_id: peId ?? null,
        action_type: synthesized.actionType,
        provider: PROVIDER,
        installation_id: repoUuid,
        project_path: deliveredPath,
        commit_sha: synthesized.commitSha,
        install_user_id: install.user_id,
        economic_actor_id: targetAgentId,
        held_reason: confirmation?.status ?? 'not_asked',
        created_at_ms: recordedAtMs,
        delivery_id: context.deliveryId,
        corroboration_owner_id: targetAgentId,
        corroboration_state: 'pending',
        sweep_state: peId ? null : 'corroboration_only_pending',
        corroboration_check_due_at_ms: peId ? null : recordedAtMs,
        ...(mergeNumber !== null
          ? { merge_number: mergeNumber }
          : {
            delivered_pusher: deliveredPusher,
            introduced_by_push: true,
          }),
      });
    } catch (err) {
      // Fail closed: without its record the held PE is never confirmed, so it never mints.
      console.error('[BitbucketWebhook] confirmation record write failed', {
        pe_id: peId ?? null,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  // (9) Cross-witness corroboration. Only a commit Bitbucket confirmed corroborates anything.
  if (confirmed) {
    for (const match of corroborationTargets) {
      if (match.envelopeId === peId) continue;
      await emitBackendCorroboration(deps, {
        targetPeId: match.envelopeId,
        targetPeHash: match.hash as string,
        signalType: 'bitbucket_webhook_attestation',
        corroboratingParty: 'bitbucket_app',
        evidence: `delivery=${context.deliveryId},commit=${synthesized.commitSha}`,
        evidenceRef: context.deliveryId,
        walletId: match.userId,
        agentId: match.agentId,
        actorAddress: '',
      });
    }
  }

  if (peId) return { kind: 'recorded', peId, peHash, confirmation: confirmed ? 'confirmed' : 'pending' };
  if (attribution !== null) return { kind: 'already_witnessed' };
  return { kind: 'unmapped' };
}
