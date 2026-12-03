/**
 * GitLab webhook handler - pure module.
 *
 * The GitLab equivalent of github-webhook.ts. Receives a GitLab project (or
 * group) webhook delivery, verifies the `X-Gitlab-Token` secret, dedups,
 * synthesizes a structural description from the payload alone (no callback to
 * GitLab - Tier A custody, we hold no token), submits a PE via the standard
 * relay path, and triggers cross-witness corroboration via CorroborationManager.
 *
 * **Differences from GitHub** (the rest is identical by design):
 *   - Auth is a constant-time compare of the `X-Gitlab-Token` header against
 *     the configured secret. GitLab does NOT HMAC-sign the body, so there is
 *     no signature-over-rawBody step. We still verify BEFORE parsing.
 *   - GitLab has no installation_id. The user links a project to their
 *     wallet via the gitlab/installs route, proving control of its path
 *     (`group/project`); the service_installs row is keyed by that proven
 *     path and records the project id named at registration. A delivery
 *     resolves by its `project.path_with_namespace` and must carry the
 *     recorded id.
 *   - Delivery dedup uses `X-Gitlab-Event-UUID`.
 *
 * Order of operations is security-critical and matches github-webhook.ts:
 *   1. Config gate (503).
 *   2. Token verify, constant-time, BEFORE parse (401).
 *   3. Parse.
 *   4. Required headers + project id.
 *   5. Install lookup (404 / 410).
 *   6. Dedup (200 idempotent).
 *   7. Synthesize-or-drop (200 no-op on insufficient payload).
 *   8. PE submission via generatePE.
 *   9. Cross-witness corroboration via emitBackendCorroboration.
 *
 * **Provider confirmation.** The per-install secret is held by the registrant,
 * so a delivery is the registrant's own claim. Before submitting, the relay asks
 * gitlab.com whether the commit the PE names exists in the registered project
 * (forge-commit-confirmation.ts). Confirmed: the PE mints as before. Not
 * confirmed (private project without read access, an outage, or a commit GitLab
 * does not have): the PE records and is held at `pending_evidence`; the
 * pending-evidence resolver asks again hourly and releases the sealed value only
 * on a successful confirmation. Corroboration of other PEs is emitted only for a
 * confirmed commit, and the parent-commit origin is kept only when GitLab
 * confirms that commit too. A second delivery that would record a PE for the
 * same event and commit of the same project (a replay under a fresh delivery
 * id) is acknowledged and records nothing.
 */

import { Timestamp } from 'firebase-admin/firestore';
import { gitLabAccountIsHuman } from './gitlab-human-account';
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
import type { GitLabAppConfig } from './gitlab-app-config';
import { commitWitnessedForAnotherActor, findPEsByCommitSha, findCommitOriginsBySha } from './pe-lookup';
import {
  attributionMetadata,
  extractGitLabAuthorKeyCandidates,
  gitLabHostedPusher,
  resolveForgeAttribution,
} from '../agent-attribution/author-mappings';
import { claimForgeCommit, deliveryHolderKey, forgeCommitHeldByOther, recordForgeCommitPe } from './forge-commit-ledger';
import { holdForgePushRange, type ForgePushRangeRecord, type ForgePushRangeStep } from './forge-push-ranges';

const PROVIDER = 'gitlab' as const;
const DELIVERIES_COLLECTION = 'witness_webhook_deliveries';
const DELIVERY_DEDUP_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days, matches GitHub.

// GitLab event header (`X-Gitlab-Event`) → action type. Anything else is
// acknowledged 200 (so GitLab stops retrying) but produces no PE.
const EVENT_TYPE_TO_ACTION_TYPE: Record<string, string> = {
  'Push Hook': 'service:gitlab_push',
  'Merge Request Hook': 'service:gitlab_mr_merged',
};

export interface GitLabWebhookResult {
  status: 200 | 400 | 401 | 403 | 404 | 410 | 503;
  body: Record<string, unknown>;
}

export interface GitLabWebhookInput {
  /** Raw request body (UTF-8). Parsed only after token verification. */
  rawBody: string;
  /** Header value `X-Gitlab-Token` - the per-webhook secret token. */
  tokenHeader: string | undefined;
  /** Header value `X-Gitlab-Event` (e.g. "Push Hook", "Merge Request Hook"). */
  eventType: string | undefined;
  /** Header value `X-Gitlab-Event-UUID` - unique per delivery, used for dedup. */
  deliveryId: string | undefined;
  /** Loaded config. Pass-through so the handler is pure. */
  config: GitLabAppConfig;
}

// -----------------------------------------------------------------------------
// Token verification (constant-time)
// -----------------------------------------------------------------------------

/**
 * Constant-time compare of the inbound `X-Gitlab-Token` against the configured
 * secret. GitLab sends the secret verbatim (no HMAC), so this is a direct
 * comparison - length-checked first because timingSafeEqual throws on length
 * mismatch. Returns false for every failure mode; caller maps to 401.
 */
export function verifyGitLabToken(
  tokenHeader: string | undefined,
  webhookSecret: string,
): boolean {
  if (!tokenHeader || typeof tokenHeader !== 'string') return false;
  const provided = Buffer.from(tokenHeader, 'utf8');
  const expected = Buffer.from(webhookSecret, 'utf8');
  if (provided.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(provided, expected);
  } catch {
    return false;
  }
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
   * HMAC-verified webhook (forge_webhook). Folded into the PE by generatePE. */
  input_origins?: InputOrigin[];
  /** The parent commit the delivery names (a push's `before`), when it names one. */
  parentSha?: string;
}

export function synthesizeFromGitLabPayload(
  eventType: string,
  payload: Record<string, unknown>,
): SynthesizedEvent | null {
  const actionType = EVENT_TYPE_TO_ACTION_TYPE[eventType];
  if (!actionType) return null;
  if (eventType === 'Push Hook') return synthesizePush(payload);
  if (eventType === 'Merge Request Hook') return synthesizeMergeRequestMerged(payload);
  return null;
}

function getProject(payload: Record<string, unknown>): { id: string; fullName: string } | null {
  const project = payload.project as Record<string, unknown> | undefined;
  if (!project) return null;
  const idRaw = project.id;
  const id =
    typeof idRaw === 'number' ? String(idRaw) : typeof idRaw === 'string' ? idRaw : null;
  const fullName =
    typeof project.path_with_namespace === 'string' ? project.path_with_namespace : null;
  if (!id || !fullName) return null;
  return { id, fullName };
}

/** GitLab lists at most this many commits in one push delivery (`total_commits_count` counts all). */
export const GITLAB_PUSH_COMMIT_LIST_MAX = 20;

/** Every commit a GitLab push delivery names, each its own witness. */
export interface GitLabPushCommits {
  readonly events: readonly SynthesizedEvent[];
  /** The push carried more commits than the delivery lists. */
  readonly truncated: boolean;
  readonly before: string | null;
  readonly after: string;
  readonly branch: string;
  readonly projectPath: string;
  readonly projectId: string;
  readonly totalCommits: number;
}

function gitLabCommitEvent(
  project: { id: string; fullName: string },
  branch: string,
  after: string,
  totalCommits: number,
  commit: Record<string, unknown>,
  parentSha: string | null,
): SynthesizedEvent | null {
  const id = typeof commit.id === 'string' ? commit.id.toLowerCase() : null;
  if (!id || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) return null;
  const added = Array.isArray(commit.added) ? commit.added.length : 0;
  const removed = Array.isArray(commit.removed) ? commit.removed.length : 0;
  const modified = Array.isArray(commit.modified) ? commit.modified.length : 0;
  const files = added + removed + modified;
  const description = `push ${id.slice(0, 8)} to ${project.fullName}/${branch}: one of ${totalCommits} commit(s), ${files} files`;
  // Prompt 2 — repo + parent commit as resolvable origins, forge_webhook witness.
  const glWitness = forgeWebhookWitness(`gitlab:${project.id}`);
  const input_origins = [resolvableOrigin(`repo:${project.fullName}`, glWitness)];
  if (parentSha) input_origins.push(resolvableOrigin(`commit:${parentSha}`, glWitness));
  return {
    actionType: 'service:gitlab_push',
    description,
    commitSha: id,
    input_origins,
    ...(parentSha ? { parentSha } : {}),
    metadata: {
      commit_sha: id,
      repo: project.fullName,
      project_id: project.id,
      branch,
      push_head_sha: after.toLowerCase(),
      commits_in_push: totalCommits,
      files_added: added,
      files_removed: removed,
      files_modified: modified,
      files_changed: files,
      synthesized_description: description,
    },
  };
}

/**
 * Every commit a GitLab push delivery lists, each as its own witness. Null when
 * the delivery lacks the push structure or deletes a branch. The delivery is the
 * registrant's own claim (the secret is theirs), so each commit is confirmed on
 * its own with GitLab before it mints.
 */
export function synthesizeGitLabPushCommits(payload: Record<string, unknown>): GitLabPushCommits | null {
  const after = typeof payload.after === 'string' ? payload.after : null;
  const ref = typeof payload.ref === 'string' ? payload.ref : null;
  const project = getProject(payload);
  const commits = Array.isArray(payload.commits) ? payload.commits : null;
  if (!after || !ref || !project || !commits) return null;
  // A branch delete pushes the zero-sha as `after`. Nothing was authored.
  if (/^0+$/.test(after)) return null;
  const branch = ref.replace(/^refs\/heads\//, '');
  const before = typeof payload.before === 'string' && /^[0-9a-f]{40,64}$/i.test(payload.before) && !/^0+$/.test(payload.before)
    ? payload.before.toLowerCase() : null;
  const counted = typeof payload.total_commits_count === 'number' && Number.isSafeInteger(payload.total_commits_count)
    ? payload.total_commits_count : commits.length;
  const totalCommits = Math.max(counted, commits.length);
  const events: SynthesizedEvent[] = [];
  for (const raw of commits) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    // The push's `before` is the parent of its only commit; with several it names none of them alone.
    const event = gitLabCommitEvent(project, branch, after, totalCommits, raw as Record<string, unknown>,
      commits.length === 1 ? before : null);
    if (event && !events.some((e) => e.commitSha === event.commitSha)) events.push(event);
  }
  return {
    events, truncated: totalCommits > events.length, before, after: after.toLowerCase(), branch,
    projectPath: project.fullName, projectId: project.id, totalCommits,
  };
}

/** The pushed head commit's witness (the commit the push ended at), or null. */
function synthesizePush(payload: Record<string, unknown>): SynthesizedEvent | null {
  const push = synthesizeGitLabPushCommits(payload);
  if (!push) return null;
  return push.events.find((event) => event.commitSha === push.after) ?? null;
}

function synthesizeMergeRequestMerged(payload: Record<string, unknown>): SynthesizedEvent | null {
  const attrs = payload.object_attributes as Record<string, unknown> | undefined;
  if (!attrs) return null;
  // GitLab emits Merge Request Hook on every state change; only `merge` counts.
  if (attrs.action !== 'merge') return null;
  const mergeCommitSha =
    typeof attrs.merge_commit_sha === 'string' ? attrs.merge_commit_sha : null;
  const iid = typeof attrs.iid === 'number' ? attrs.iid : null;
  const targetBranch = typeof attrs.target_branch === 'string' ? attrs.target_branch : null;
  const project = getProject(payload);

  // GitLab's MR webhook does not carry additions/deletions/changed_files by
  // default, so they are not required (and recorded as null). The merge
  // commit sha, MR iid, target branch, and project are required for a real
  // structural description.
  if (!mergeCommitSha || iid == null || !targetBranch || !project) return null;

  const shortSha = mergeCommitSha.slice(0, 8);
  const description =
    `MR !${iid} merged ${shortSha} into ${project.fullName}/${targetBranch}`;

  return {
    actionType: 'service:gitlab_mr_merged',
    description,
    commitSha: mergeCommitSha,
    metadata: {
      commit_sha: mergeCommitSha,
      repo: project.fullName,
      project_id: project.id,
      branch: targetBranch,
      mr_iid: iid,
      synthesized_description: description,
    },
  };
}

// -----------------------------------------------------------------------------
// Delivery-level dedup
// -----------------------------------------------------------------------------

export async function checkAndMarkDelivery(
  deps: { db: AgentBankDeps['db'] },
  key: { userId: string; provider: 'gitlab'; deliveryId: string },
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
 * Event-level dedup: one record per (project, event, commit). The delivery id
 * is not covered by the secret, so a captured delivery could be replayed under
 * a fresh id; this makes the replay a no-op whatever id it carries. Kept
 * without expiry, like the commit itself.
 */
export async function checkAndMarkCommitEvent(
  deps: { db: AgentBankDeps['db'] },
  key: { provider: 'gitlab'; installationId: string; eventType: string; commitSha: string },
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

export async function handleGitLabWebhook(
  deps: AgentBankDeps,
  input: GitLabWebhookInput,
): Promise<GitLabWebhookResult> {
  // (1) Config gate
  if (!input.config.enabled || !input.config.webhookSecret) {
    return { status: 503, body: { error: 'gitlab_webhook_not_configured' } };
  }

  // (2) Parse. B2 (, per-install secrets) inverted the old
  // verify-before-parse order OF NECESSITY: the secret a delivery must match
  // is the INSTALL's own, and the install key (project id) lives in the body.
  // The parse is a bounded JSON.parse (express's global body limit) with no
  // processing of attacker-controlled content beyond field reads; NOTHING
  // else happens before a secret verifies — see the ordering note at (4).
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(input.rawBody);
  } catch {
    return { status: 400, body: { error: 'invalid_json' } };
  }
  if (!payload || typeof payload !== 'object') {
    return { status: 400, body: { error: 'invalid_payload_shape' } };
  }

  // (3) Required headers + project id (GitLab's per-user install key).
  if (!input.eventType || !input.deliveryId) {
    return { status: 400, body: { error: 'missing_required_headers' } };
  }
  const project = getProject(payload);
  if (!project) {
    return { status: 400, body: { error: 'missing_project_id' } };
  }

  // (4) Install lookup, then VERIFY — the invariants, enumeration-safe:
  //  - an install WITH a per-install secret verifies against ITS OWN secret
  //    and never the app-wide one (a secret holder can forge deliveries only
  //    against their own install);
  //  - a secret-less row (one registered before per-install secrets) verifies
  //    against the app-wide secret, and is then refused for want of a control
  //    proof until the project is registered again;
  //  - an UNREGISTERED project id answers 401 unless the caller presents the
  //    app-wide (operator) secret, so an unauthenticated probe cannot
  //    enumerate which projects are registered (the old order got this for
  //    free by verifying first; this preserves it);
  //  - revocation (410) is disclosed only AFTER a successful verify.
  // A proven registration is found by the path the forge delivered (the
  // proven path holds the project, never the claimed id); a row keyed only by
  // the id is an earlier registration, found so it can be told to register
  // again, and authenticates nothing.
  const deliveredPath = normalizeProjectPath(PROVIDER, project.fullName);
  const provenInstall = deliveredPath === null
    ? null
    : await getProvenServiceInstallByProjectPath(deps.db, PROVIDER, deliveredPath);
  const install: ServiceInstallDocument | null = provenInstall
    ?? await getServiceInstallByInstallationId(deps.db, PROVIDER, project.id);
  if (!install) {
    if (!verifyGitLabToken(input.tokenHeader, input.config.webhookSecret)) {
      return { status: 401, body: { error: 'invalid_token' } };
    }
    return { status: 404, body: { error: 'install_not_found' } };
  }
  const perInstallSecret = typeof install.webhook_secret === 'string' && install.webhook_secret.length > 0
    ? install.webhook_secret
    : null;
  const verified = perInstallSecret !== null
    ? verifyGitLabToken(input.tokenHeader, perInstallSecret)
    : verifyGitLabToken(input.tokenHeader, input.config.webhookSecret);
  if (!verified) {
    return { status: 401, body: { error: 'invalid_token' } };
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
  if (install.installation_id !== project.id) {
    return { status: 403, body: { error: 'project_id_mismatch' } };
  }
  // The forge sends the project id and its path together. A delivery for this
  // install whose path is not the one the registration proved (a renamed
  // project included) is refused until the project is registered again.
  if (!installProjectPathMatches(install, project.fullName)) {
    return { status: 403, body: { error: 'project_path_mismatch' } };
  }
  // The delivery id becomes part of a document id; one that is not a plain
  // token identifies nothing.
  if (!isUsableInstallationId(input.deliveryId)) {
    return { status: 400, body: { error: 'invalid_delivery_id' } };
  }

  // Confirm the account type before marking a hosted push so transient forge
  // lookup failures remain retryable. The signed push supplies the identity.
  const pushCommits = input.eventType === 'Push Hook' ? synthesizeGitLabPushCommits(payload) : null;
  const hostedCommit = pushCommits?.events.find((event) =>
    gitLabHostedPusher(perCommitPayload(payload, event.commitSha)) !== null);
  const hostedPusher = hostedCommit ? gitLabHostedPusher(perCommitPayload(payload, hostedCommit.commitSha)) : null;
  let humanPusher = false;
  if (hostedPusher) {
    try {
      humanPusher = await gitLabAccountIsHuman(hostedPusher);
    } catch {
      return { status: 503, body: { error: 'pusher_account_lookup_unavailable' } };
    }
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

  // (7) Synthesize or drop. A push is one witness PER COMMIT it carries.
  const single = input.eventType === 'Push Hook' ? null : synthesizeFromGitLabPayload(input.eventType, payload);
  if (pushCommits === null && single === null) {
    console.warn('[GitLabWebhook] dropped_unsynthesizable', {
      event_type: input.eventType,
      delivery_id: input.deliveryId,
      project_id: project.id,
    });
    return { status: 200, body: { dropped: true, reason: 'unsynthesizable_or_unsupported_event' } };
  }

  const context: GitLabDeliveryContext = {
    deps, install, projectId: project.id, deliveredPath: deliveredPath as string,
    eventType: input.eventType, deliveryId: input.deliveryId,
  };

  if (pushCommits !== null) {
    const events: SynthesizedEvent[] = [...pushCommits.events];
    const commitBodies = new Map<string, Record<string, unknown>>();
    for (const raw of Array.isArray(payload.commits) ? payload.commits : []) {
      const body = raw as Record<string, unknown>;
      if (body && typeof body.id === 'string') commitBodies.set(body.id.toLowerCase(), body);
    }
    let rangeHeld = false;
    if (pushCommits.truncated) {
      // GitLab lists at most 20 commits. The rest of the push is read from GitLab
      // itself (a new branch: against the default branch); each commit is still
      // confirmed on its own before it records. What cannot be read now is kept
      // as a range and read later: a push is never cut short.
      const listed = await forgeConfirmation.fetchProviderPushCommits(
        { provider: PROVIDER, installationId: project.id, projectPath: deliveredPath as string },
        pushCommits.before, pushCommits.after, forgeConfirmation.installReadToken(install),
      );
      if (listed.status === 'listed') {
        for (const commit of listed.commits) {
          if (events.some((event) => event.commitSha === commit.sha)) continue;
          const body = gitLabListedCommitBody(commit);
          const event = gitLabCommitEvent({ id: project.id, fullName: pushCommits.projectPath }, pushCommits.branch,
            pushCommits.after, pushCommits.totalCommits, body, null);
          if (event) { events.push(event); commitBodies.set(commit.sha, body); }
        }
      }
      if (listed.status !== 'listed' || !listed.complete) {
        await holdForgePushRange(deps.db, {
          provider: PROVIDER, installation_id: project.id, project_path: deliveredPath as string, install_user_id: install.user_id,
          delivery_id: input.deliveryId, branch: pushCommits.branch, tip_sha: pushCommits.after, base_sha: pushCommits.before,
          resume: listed.status === 'listed' ? listed.next ?? null : null,
          pusher: gitLabRangePusher(payload, humanPusher), received_at_ms: Date.now(),
          reason: listed.status === 'listed' ? 'bounded_read' : listed.reason,
        });
        rangeHeld = true;
      }
    }
    const recorded: Array<{ commit_sha: string; pe_id: string; provider_confirmation: string }> = [];
    let alreadyWitnessed = 0;
    let replayed = 0;
    for (const event of events) {
      const commitPayload = {
        after: event.commitSha, commits: [commitBodies.get(event.commitSha) ?? {}],
        user_id: payload.user_id, user_username: payload.user_username, user_email: payload.user_email,
      };
      const outcome = await recordGitLabWitness(context, event,
        extractGitLabAuthorKeyCandidates(commitPayload, humanPusher), null);
      if (outcome.kind === 'recorded') recorded.push({ commit_sha: event.commitSha, pe_id: outcome.peId, provider_confirmation: outcome.confirmation });
      if (outcome.kind === 'already_witnessed') alreadyWitnessed += 1;
      if (outcome.kind === 'replayed') replayed += 1;
    }
    if (recorded.length === 0) {
      if (rangeHeld) return { status: 200, body: { held: true, reason: 'push_range_held' } };
      // Every commit this delivery names was recorded by an earlier delivery of the
      // same event: a replay under a fresh delivery id, acknowledged, recording nothing.
      if (events.length > 0 && replayed === events.length) {
        return { status: 200, body: { idempotent: true, reason: 'commit_event_already_recorded' } };
      }
      return {
        status: 200,
        body: { dropped: true, reason: events.length === 0 ? 'no_commit_introduced_by_push'
          : alreadyWitnessed > 0 ? 'commit_already_witnessed' : 'unmapped_author' },
      };
    }
    const last = recorded[recorded.length - 1];
    return {
      status: 200,
      body: { pe_id: last.pe_id, provider_confirmation: last.provider_confirmation, commits: recorded, ...(rangeHeld ? { held: true } : {}) },
    };
  }

  const synthesized = single as SynthesizedEvent;
  const mergeNumber = forgeConfirmation.isForgeMergeActionType(synthesized.actionType)
    && typeof synthesized.metadata.mr_iid === 'number' ? synthesized.metadata.mr_iid as number : null;
  const outcome = await recordGitLabWitness(context, synthesized,
    extractGitLabAuthorKeyCandidates({ object_attributes: payload.object_attributes }, humanPusher), mergeNumber);
  if (outcome.kind === 'recorded') {
    return { status: 200, body: { pe_id: outcome.peId, pe_hash: outcome.peHash, provider_confirmation: outcome.confirmation } };
  }
  if (outcome.kind === 'replayed') return { status: 200, body: { idempotent: true, reason: 'commit_event_already_recorded' } };
  if (outcome.kind === 'already_witnessed') return { status: 200, body: { dropped: true, reason: 'commit_already_witnessed' } };
  return { status: 200, body: { dropped: true, reason: 'unmapped_author' } };
}

/** A commit GitLab listed for a range (compare entry or history entry), shaped as a delivery's commit: its author's email. */
function gitLabListedCommitBody(commit: forgeConfirmation.ProviderPushCommit): Record<string, unknown> {
  return { id: commit.sha, author: { email: commit.body.author_email } };
}

/** The delivery's pusher fields, kept with a held range exactly as intake attributes by. */
function gitLabRangePusher(payload: Record<string, unknown>, humanPusher: boolean): ForgePushRangeRecord['pusher'] {
  const id = typeof payload.user_id === 'number' && Number.isSafeInteger(payload.user_id) ? payload.user_id : null;
  const text = (x: unknown): string | null => (typeof x === 'string' && x.length <= 256 ? x : null);
  return { user_id: id, user_username: text(payload.user_username), user_email: text(payload.user_email), human: humanPusher };
}

/**
 * The hourly sweep's step for one held GitLab range: the rest of the push read
 * from GitLab, and each commit recorded exactly as intake would have (the
 * replay guard skips the commits intake already recorded).
 */
export async function expandHeldGitLabRange(
  deps: AgentBankDeps,
  range: ForgePushRangeRecord,
): Promise<ForgePushRangeStep> {
  const install = await getProvenServiceInstallByProjectPath(deps.db, PROVIDER, range.project_path);
  if (install === null || install.revoked_at !== null || install.user_id !== range.install_user_id
    || install.installation_id !== range.installation_id || !installControlProven(install)) {
    return { kind: 'abandon', reason: 'install_changed' };
  }
  const startPage = range.resume !== null && /^[1-9][0-9]{0,5}$/.test(range.resume) ? Number(range.resume) : 1;
  const listed = await forgeConfirmation.fetchProviderPushCommits(
    { provider: PROVIDER, installationId: range.installation_id, projectPath: range.project_path },
    range.base_sha, range.tip_sha, forgeConfirmation.installReadToken(install), undefined, startPage,
  );
  if (listed.status !== 'listed') return { kind: 'retry', reason: listed.reason };
  const context: GitLabDeliveryContext = {
    deps, install, projectId: range.installation_id, deliveredPath: range.project_path,
    eventType: 'Push Hook', deliveryId: range.delivery_id,
  };
  const pusher = range.pusher;
  let recorded = 0;
  for (const commit of listed.commits) {
    const body = gitLabListedCommitBody(commit);
    const event = gitLabCommitEvent({ id: range.installation_id, fullName: range.project_path }, range.branch,
      range.tip_sha, listed.commits.length, body, null);
    if (event === null) continue;
    const commitPayload = {
      after: event.commitSha, commits: [body],
      user_id: pusher.user_id, user_username: pusher.user_username, user_email: pusher.user_email,
    };
    const outcome = await recordGitLabWitness(context, event,
      extractGitLabAuthorKeyCandidates(commitPayload, pusher.human === true), null);
    if (outcome.kind === 'recorded') recorded += 1;
  }
  if (!listed.complete && typeof listed.next === 'string') return { kind: 'progress', recorded, resume: listed.next };
  return { kind: 'done', recorded };
}

/** The delivery fields one commit's attribution reads, as if the push carried only that commit. */
function perCommitPayload(payload: Record<string, unknown>, commitSha: string): Record<string, unknown> {
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  const commit = commits.find((c) => {
    const id = (c as Record<string, unknown> | null)?.id;
    return typeof id === 'string' && id.toLowerCase() === commitSha;
  });
  return {
    after: commitSha, commits: commit ? [{ ...(commit as Record<string, unknown>), id: commitSha }] : [],
    user_id: payload.user_id, user_username: payload.user_username, user_email: payload.user_email,
  };
}

interface GitLabDeliveryContext {
  readonly deps: AgentBankDeps;
  readonly install: ServiceInstallDocument;
  readonly projectId: string;
  readonly deliveredPath: string;
  readonly eventType: string;
  readonly deliveryId: string;
}

type GitLabWitnessOutcome =
  | { readonly kind: 'recorded'; readonly peId: string; readonly peHash: string | undefined; readonly confirmation: 'confirmed' | 'pending' }
  | { readonly kind: 'already_witnessed' }
  | { readonly kind: 'replayed' }
  | { readonly kind: 'unmapped' };

/**
 * Attribute, confirm and record ONE commit (a pushed commit or a merge). The
 * commit records only when GitLab confirms it exists in this project, that the
 * author (or, for a shared vendor author, the person GitLab records as having
 * first pushed it) is the attributed actor, and, for a push, that no push
 * GitLab recorded before this install's registration carried it; and only when
 * no other forge witness holds the commit already.
 */
async function recordGitLabWitness(
  context: GitLabDeliveryContext,
  synthesized: SynthesizedEvent,
  candidates: ReturnType<typeof extractGitLabAuthorKeyCandidates>,
  mergeNumber: number | null,
): Promise<GitLabWitnessOutcome> {
  const { deps, install, projectId, deliveredPath } = context;
  const scope = installForgeAccountScope(install) as string;
  // (8) Attribution: a proven mapping under this project's scope, or the install
  // owner's own proven GitLab identity. The scope of a self-serve install is its
  // proven path: one active registration holds it.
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
    // (8b) Replay guard: once per event and commit of this project, whatever
    // delivery id it arrives under (the id is not covered by the secret).
    const commitEventSeen = await checkAndMarkCommitEvent(deps, {
      provider: PROVIDER,
      installationId: projectId,
      eventType: context.eventType,
      commitSha: synthesized.commitSha,
    });
    if (commitEventSeen) return { kind: 'replayed' };
  }
  // One forge witness per commit: a commit another witness holds earns nothing here.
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
  // (8c) Provider confirmation, asked only when something depends on the answer.
  const confirmation = willRecord || corroborationTargets.length > 0
    ? await forgeConfirmation.confirmForgeCommits(
      { provider: PROVIDER, installationId: projectId, projectPath: deliveredPath },
      {
        required: [synthesized.commitSha],
        optional: synthesized.parentSha ? [synthesized.parentSha] : [],
        author: forgeConfirmation.attributedAuthorshipCheck(deps.db, {
          provider: PROVIDER,
          forgeAccountId: scope,
          sourceOwnerWalletId: install.user_id,
          expectedActorId: targetAgentId,
          subject: mergeNumber !== null
            ? { kind: 'merge', number: mergeNumber }
            // A webhook asks about few earlier pushes; a longer search is the hourly resolver's.
            : {
              kind: 'push', receivedAtMs, headChecks: forgeConfirmation.INTAKE_PUSH_HEAD_CHECKS,
              registeredAtMs: install.installed_at,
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
  // The parent-commit origin stays only when GitLab confirmed that commit too.
  const confirmedOrigins = (synthesized.input_origins ?? []).filter((origin) =>
    !origin.origin_identifier.startsWith('commit:')
    || (confirmation !== null && confirmation.status === 'confirmed'
      && confirmation.optionalConfirmed.includes(origin.origin_identifier.slice('commit:'.length))));

  // Prompt 2 — order-independence (device-first): union any prior same-commit
  // device origins into this forge PE's canonical origins. Best-effort, never blocks.
  let glUnionedOrigins = confirmedOrigins;
  try {
    const prior = await findCommitOriginsBySha(deps.db, synthesized.commitSha);
    if (prior.length > 0) glUnionedOrigins = mergeInputOrigins(confirmedOrigins, prior);
  } catch (err) {
    console.warn('[gitlab-webhook] prior-commit origin union failed (non-blocking):', err);
  }

  const { peId, peHash } = recordPE ? await generatePE(deps, {
    walletId: targetWalletId,
    agentId: targetAgentId,
    actorAddress: attribution?.agentAddress ?? '',
    actionType: synthesized.actionType,
    input_origins: glUnionedOrigins,
    // A per-install secret authenticates this delivery, but its holder could
    // name any repo or commit, so the secret alone witnesses nothing. GitLab's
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
      installation_id: projectId,
      witness: 'gitlab_webhook',
      attribution: attributionMetadata(PROVIDER, install.user_id, attribution),
    },
  }) : { peId: undefined, peHash: undefined };
  // The ledger entry this delivery holds names its PE (the same PE under any other key is the same holder).
  if (recordPE && confirmed && peId) await recordForgeCommitPe(deps.db, synthesized.commitSha, holderKey, peId);

  // An unconfirmed delivery that something depends on keeps a durable record of
  // what to ask GitLab later.
  if (!confirmed && (peId || corroborationTargets.length > 0)) {
    const recordedAtMs = Date.now();
    try {
      await forgeConfirmation.recordForgeCommitConfirmation(deps.db, {
        schema_version: 'forge-commit-confirmation/v1',
        pe_id: peId ?? null,
        action_type: synthesized.actionType,
        provider: PROVIDER,
        installation_id: projectId,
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
        ...(mergeNumber !== null ? { merge_number: mergeNumber } : { registered_at_ms: install.installed_at }),
      });
    } catch (err) {
      // Fail closed: without its record the held PE is never confirmed, so it never mints.
      console.error('[GitLabWebhook] confirmation record write failed', {
        pe_id: peId ?? null,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  // (9) Cross-witness corroboration. Only a commit GitLab confirmed corroborates anything.
  if (confirmed) {
    for (const match of corroborationTargets) {
      if (match.envelopeId === peId) continue;
      await emitBackendCorroboration(deps, {
        targetPeId: match.envelopeId,
        targetPeHash: match.hash as string,
        signalType: 'gitlab_webhook_attestation',
        corroboratingParty: 'gitlab_app',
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
