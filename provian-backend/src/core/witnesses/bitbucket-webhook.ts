/**
 * Bitbucket webhook handler - pure module.
 *
 * The Bitbucket equivalent of github-webhook.ts / gitlab-webhook.ts. Receives
 * a Bitbucket webhook delivery, verifies the `X-Hub-Signature` HMAC over the
 * raw body, dedups, synthesizes a structural description from the payload
 * alone (no callback to Bitbucket - Tier A custody, we hold no token), submits
 * a PE via the standard relay path, and triggers cross-witness corroboration
 * via CorroborationManager.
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
import { findPEsByCommitSha, findCommitOriginsBySha } from './pe-lookup';
import {
  attributionMetadata,
  extractBitbucketAuthorKeyCandidates,
  resolveAgentAuthorAttribution,
} from '../agent-attribution/author-mappings';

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

function synthesizePush(payload: Record<string, unknown>): SynthesizedEvent | null {
  const repo = getRepository(payload);
  const push = payload.push as Record<string, unknown> | undefined;
  const changes = push && Array.isArray(push.changes) ? push.changes : null;
  if (!repo || !changes) return null;

  // A push delivery can carry multiple branch changes. Use the first branch
  // change with a non-null `new` target as the representative head commit, and
  // count commits across all branch changes. Branch/tag deletions have
  // `closed: true` / `new: null` and are skipped (nothing was authored).
  let headSha: string | null = null;
  let branch: string | null = null;
  let parentSha: string | null = null;
  let totalCommits = 0;
  for (const ch of changes) {
    const c = ch as Record<string, unknown>;
    if (c.closed === true) continue;
    const next = c.new as Record<string, unknown> | undefined;
    if (!next || next.type !== 'branch') continue;
    const target = next.target as Record<string, unknown> | undefined;
    const hash = target && typeof target.hash === 'string' ? target.hash : null;
    const name = typeof next.name === 'string' ? next.name : null;
    if (!hash || !name) continue;
    if (/^0+$/.test(hash)) continue;
    if (headSha === null) {
      headSha = hash;
      branch = name;
      // The branch change's `old` target is the PARENT commit (an origin).
      const old = c.old as Record<string, unknown> | undefined;
      const oldTarget = old && old.target as Record<string, unknown> | undefined;
      parentSha = oldTarget && typeof oldTarget.hash === 'string' ? oldTarget.hash : null;
    }
    if (Array.isArray(c.commits)) totalCommits += c.commits.length;
  }
  if (!headSha || !branch) return null;

  const shortSha = headSha.slice(0, 8);
  const description =
    `push ${shortSha} to ${repo.fullName}/${branch}: ${totalCommits} commit(s)`;

  // Prompt 2 — repo + parent commit as resolvable origins, forge_webhook witness.
  const bbWitness = forgeWebhookWitness(`bitbucket:${repo.uuid ?? repo.fullName}`);
  const input_origins = [resolvableOrigin(`repo:${repo.fullName}`, bbWitness)];
  if (parentSha && /^[0-9a-f]{7,64}$/i.test(parentSha) && !/^0+$/.test(parentSha)) {
    input_origins.push(resolvableOrigin(`commit:${parentSha.toLowerCase()}`, bbWitness));
  }

  return {
    actionType: 'service:bitbucket_push',
    description,
    commitSha: headSha,
    input_origins,
    ...(parentSha && /^[0-9a-f]{7,64}$/i.test(parentSha) && !/^0+$/.test(parentSha)
      ? { parentSha: parentSha.toLowerCase() }
      : {}),
    metadata: {
      commit_sha: headSha,
      repo: repo.fullName,
      repo_uuid: repo.uuid,
      branch,
      commits_in_push: totalCommits,
      // Bitbucket's push payload does not enumerate per-file changes; null by design.
      files_changed: null,
      synthesized_description: description,
    },
  };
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

  // (7) Synthesize or drop.
  const synthesized = synthesizeFromBitbucketPayload(input.eventKey, payload);
  if (!synthesized) {
    console.warn('[BitbucketWebhook] dropped_unsynthesizable', {
      event_key: input.eventKey,
      delivery_id: input.deliveryId,
      repo_uuid: repo.uuid,
    });
    return { status: 200, body: { dropped: true, reason: 'unsynthesizable_or_unsupported_event' } };
  }

  // (8) Attribution. The PE is submitted through the standard server-side path;
  // attestation tier is software (no device key on this path). service:* is
  // external_proof_priced: a confirmed software-tier witness prices at the
  // family's 0.8x software discount — 3.0x weight x 0.8x = 2.4x — priced down by
  // novelty decay, with chain-verified corroboration lifting to the flat 1.0x.
  // Cross-witness mint-once dedup still runs inside recordPEAccrual off
  // metadata.commit_sha (see commit-mint-claim.ts): if the local observer
  // already recorded this commit, this PE records as 'corroborated_duplicate'.
  const attribution = await resolveAgentAuthorAttribution(deps.db, {
    provider: PROVIDER,
    // The forge-account scope of a self-serve install is its proven path
    // (installForgeAccountScope): one active registration holds it, so no
    // other wallet's mappings can attribute this delivery.
    forgeAccountId: installForgeAccountScope(install) as string,
    sourceOwnerWalletId: install.user_id,
    candidates: extractBitbucketAuthorKeyCandidates(input.eventKey === 'repo:push'
      ? { push: payload.push, actor: payload.actor }
      : { pullrequest: payload.pullrequest }, synthesized.commitSha),
  });
  const targetWalletId = attribution?.agentWalletId ?? install.user_id;
  const targetAgentId = attribution?.agentId ?? targetWalletId;

  // (8b) Replay guard: a delivery that records a PE records it once per event
  // and commit of this repository, whatever delivery id it arrives under (the
  // id is not covered by the signature, and the attribution fields are the
  // sender's).
  if (attribution) {
    const commitEventSeen = await checkAndMarkCommitEvent(deps, {
      provider: PROVIDER,
      installationId: repo.uuid,
      eventType: input.eventKey,
      commitSha: synthesized.commitSha,
    });
    if (commitEventSeen) {
      return { status: 200, body: { idempotent: true, reason: 'commit_event_already_recorded' } };
    }
  }

  // The prior PEs this delivery could corroborate. F25 (S2 2026-09-10): scoped
  // to the owner this delivery attributes the commit to, compared in the
  // AGENT-ID namespace: match.userId is the target PE's stored user_id
  // (= agent_id), so the attributed owner is targetAgentId (= attribution.agentId
  // when mapped, else install.user_id), NOT targetWalletId — comparing the wallet
  // doc id would over-suppress every mapped agent's own corroboration (Sec.
  // Invariant #8). Forge + device witness must name the same owner, else any
  // installer could lift a foreign PE by re-pushing its commit SHA.
  const corroborationTargets = (await findPEsByCommitSha(deps.db, synthesized.commitSha, PROVIDER))
    .filter((match) => !!match.hash && match.userId === targetAgentId);

  // The delivery names who wrote the commit, but only the provider's own record
  // decides it: confirmation also checks that the provider attributes the
  // commit (or the merge) to this same actor.
  const receivedAtMs = Date.now();
  const mergeNumber = forgeConfirmation.isForgeMergeActionType(synthesized.actionType)
    && typeof synthesized.metadata.pr_id === 'number' ? synthesized.metadata.pr_id as number : null;
  // Bitbucket's API records no pusher: for a vendor-authored commit, the person
  // the signed delivery names as its actor is credited once Bitbucket confirms
  // the commit is in this repository.
  const deliveredPusher = mergeNumber === null ? forgeConfirmation.bitbucketDeliveredPusher(payload.actor) : null;
  // (8c) Provider confirmation: does Bitbucket have this commit in this
  // repository? The UUID and proven path are the registration's, checked
  // above. Asked only when something depends on the answer (a PE to record, or
  // a PE to corroborate). The parent commit is not asked about: Bitbucket's
  // unauthenticated API allowance is small, so the parent-commit origin, which
  // carries no value, is left out rather than spend a call on it.
  const confirmation = attribution !== null || corroborationTargets.length > 0
    ? await forgeConfirmation.confirmForgeCommits(
      { provider: PROVIDER, installationId: repo.uuid, projectPath: deliveredPath as string },
      {
        required: [synthesized.commitSha],
        author: forgeConfirmation.attributedAuthorshipCheck(deps.db, {
          provider: PROVIDER,
          forgeAccountId: installForgeAccountScope(install) as string,
          sourceOwnerWalletId: install.user_id,
          expectedActorId: targetAgentId,
          subject: mergeNumber !== null
            ? { kind: 'merge', number: mergeNumber }
            : { kind: 'push', receivedAtMs: receivedAtMs, deliveredPusher },
        }),
      },
      forgeConfirmation.installReadToken(install),
    )
    : null;
  const confirmed = confirmation !== null && confirmation.status === 'confirmed';
  // Every commit the PE names is one Bitbucket confirmed: the parent-commit origin is dropped.
  const confirmedOrigins = (synthesized.input_origins ?? []).filter((origin) =>
    !origin.origin_identifier.startsWith('commit:'));

  // Prompt 2 — order-independence (device-first): union any prior same-commit
  // device origins into this forge PE's canonical origins. Forge-first is unioned
  // at corroboration time (commit-takeover.ts). Best-effort, never blocks.
  let bbUnionedOrigins = confirmedOrigins;
  try {
    const prior = await findCommitOriginsBySha(deps.db, synthesized.commitSha);
    if (prior.length > 0) bbUnionedOrigins = mergeInputOrigins(confirmedOrigins, prior);
  } catch (err) {
    console.warn('[bitbucket-webhook] prior-commit origin union failed (non-blocking):', err);
  }

  const { peId, peHash } = attribution ? await generatePE(deps, {
    walletId: targetWalletId,
    agentId: targetAgentId,
    actorAddress: attribution?.agentAddress ?? '',
    actionType: synthesized.actionType,
    // Prompt 2: resolvable origins (repo, parent commit) the webhook witnessed,
    // unioned with any prior same-commit device origins (device-first order).
    input_origins: bbUnionedOrigins,
    // A per-install secret authenticates this delivery, but its holder could
    // name any repo or commit, so the secret alone witnesses nothing. Bitbucket's
    // own confirmation that the commit exists in this repository is what stamps
    // the evidence verified. Without it the PE seals `pending_evidence` bound to
    // this commit, and mints only when the resolver confirms it.
    durableViaOrdinaryIntake: true,
    // An unconfirmed commit is not a witness of anything yet: the PE takes no
    // (actor, commit) mint-once slot, reserves none, blocks none, and neither
    // corroborates nor demotes another PE. Confirmation later resolves the slot
    // exactly as a confirmed delivery would have now.
    ...(confirmed ? {} : { observedCanonicalEventId: synthesized.commitSha, commitClaimDeferred: true }),
    metadata: {
      ...synthesized.metadata,
      verified: confirmed,
      provider_confirmation: confirmed ? 'confirmed' : 'pending',
      delivery_id: input.deliveryId,
      installation_id: repo.uuid,
      witness: 'bitbucket_webhook',
      attribution: attributionMetadata(PROVIDER, install.user_id, attribution),
    },
  }) : {};

  // An unconfirmed delivery that something depends on keeps a durable record of
  // what to ask Bitbucket later: a held PE's record (the pending-evidence resolver
  // confirms it, promotes the PE and sends the corroboration signal), or, when
  // the delivery recorded no PE but other PEs carry the commit, a
  // corroboration-only record the corroboration sweep confirms and signals.
  if (!confirmed && (peId || corroborationTargets.length > 0)) {
    const recordedAtMs = Date.now();
    try {
      await forgeConfirmation.recordForgeCommitConfirmation(deps.db, {
        schema_version: 'forge-commit-confirmation/v1',
        pe_id: peId ?? null,
        action_type: synthesized.actionType,
        provider: PROVIDER,
        installation_id: repo.uuid,
        project_path: deliveredPath as string,
        commit_sha: synthesized.commitSha,
        install_user_id: install.user_id,
        economic_actor_id: targetAgentId,
        held_reason: confirmation?.status ?? 'not_asked',
        created_at_ms: recordedAtMs,
        delivery_id: input.deliveryId,
        corroboration_owner_id: targetAgentId,
        corroboration_state: 'pending',
        sweep_state: peId ? null : 'corroboration_only_pending',
        corroboration_check_due_at_ms: peId ? null : recordedAtMs,
        ...(mergeNumber !== null ? { merge_number: mergeNumber } : { delivered_pusher: deliveredPusher }),
      });
    } catch (err) {
      // Fail closed: without its record the held PE is never confirmed, so it never mints.
      console.error('[BitbucketWebhook] confirmation record write failed', {
        pe_id: peId ?? null,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  // (9) Bidirectional cross-witness corroboration via CorroborationManager.
  // corroboratingParty is the system actor 'bitbucket_app' (distinct from the
  // user's wallet id, so the self-corroboration guard does not reject it).
  // Only a commit Bitbucket confirmed corroborates anything: an unconfirmed one
  // is unverifiable evidence, which is refused rather than sent.
  if (confirmed) {
    for (const match of corroborationTargets) {
      if (match.envelopeId === peId) continue;
      await emitBackendCorroboration(deps, {
        targetPeId: match.envelopeId,
        targetPeHash: match.hash as string,
        signalType: 'bitbucket_webhook_attestation',
        corroboratingParty: 'bitbucket_app',
        evidence: `delivery=${input.deliveryId},commit=${synthesized.commitSha}`,
        evidenceRef: input.deliveryId,
        walletId: match.userId,
        agentId: match.agentId,
        actorAddress: '',
      });
    }
  }

  if (!peId) return { status: 200, body: { dropped: true, reason: 'unmapped_author' } };
  return {
    status: 200,
    body: { pe_id: peId, pe_hash: peHash, provider_confirmation: confirmed ? 'confirmed' : 'pending' },
  };
}
