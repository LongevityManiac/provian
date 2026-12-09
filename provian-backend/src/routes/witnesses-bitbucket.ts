/**
 * Express dispatch for the Bitbucket webhook handler + minimal install
 * management. Mirrors routes/witnesses-gitlab.ts.
 *
 * Mounted by server.ts at `/v1/witnesses` so the full paths are
 * `POST /v1/witnesses/bitbucket/webhook` and `…/bitbucket/installs*`.
 *
 * Bitbucket has no GitHub-App-style OAuth install dance. Registration is
 * two calls. `begin` (body { repo_uuid }) returns a public SSH key the relay
 * generated for this attempt; the registrant adds it to the repository as an
 * access key, which needs repository admin. `verify` (body { repo_uuid,
 * project_path }) has the relay read that path on bitbucket.org with the key
 * (core/witnesses/forge-deploy-key.ts); on success it returns the per-install
 * webhook secret, which the user sets as the repository webhook's Secret.
 * Registration takes no forge credential. Only repositories on bitbucket.org
 * can be registered. The registration is keyed by the proven path and records
 * the repository UUID; a delivery resolves by its path and must carry that
 * UUID. A registration without proof authenticates nothing.
 *
 * A push mints only after api.bitbucket.org confirms the commit exists in the
 * repository. Verify reports whether the repository is publicly readable; for
 * a private one the owner gives the relay a read-only token through
 * `/bitbucket/installs/:installation_id/read-token` (or the wallet-auth
 * `/installs/bitbucket/:installation_id/read-token`), used only for that check.
 *
 * Config is loaded at factory time (read-once-at-startup pattern). Disabling
 * the connector means unsetting BITBUCKET_WEBHOOK_SECRET and restarting -
 * routes stay mounted but the webhook returns 503.
 */

import { Router, type Request, type Response } from 'express';
import { decodeKeysetCursor } from '../core/pagination/keyset-cursor';
import type { AgentBankDeps } from '../core/agent-bank/types';
import { handleBitbucketWebhook, normalizeRepoUuid } from '../core/witnesses/bitbucket-webhook';
import { loadBitbucketAppConfig } from '../core/witnesses/bitbucket-app-config';
import {
  createServiceInstall,
  getProvenServiceInstallByProjectPath,
  readServiceInstallPage,
  installControlProven,
  isUsableInstallationId,
  revokeOwnedServiceInstalls,
  ServiceInstallOwnedByOtherUserError,
} from '../core/witnesses/service-installs';
import {
  beginDeployKeyAttempt,
  deployKeyInstructions,
  httpStatusForVerifyFailure,
  normalizeProjectPath,
  verifyDeployKeyAttempt,
  type ProbeRunner,
  type RefLister,
} from '../core/witnesses/forge-deploy-key';
import { recordBitbucketRefSnapshot } from '../core/witnesses/bitbucket-ref-heads';
import { fetchBitbucketRefHeads } from '../core/witnesses/forge-commit-confirmation';
import { generatePE } from '../core/agent-bank/pe-utils';
import {
  clearInstallReadToken,
  readAccessInstructions,
  readAccessView,
  readAccessViewWithSnapshot,
  recordRepoVisibility,
  setInstallReadToken,
  type ProveIdentityFn,
  type RepoProbeFn,
} from '../core/witnesses/forge-read-access';
import { createDeviceAuthMiddleware } from './middleware/device-auth';
import { createWalletOwnerAuthMiddleware } from './middleware/wallet-owner-auth';

const PROVIDER = 'bitbucket' as const;
// Bitbucket repository UUIDs are UUIDs, optionally wrapped in braces. We
// normalize (strip braces, lowercase) before use, so accept either form.
const REPO_UUID_RE = /^\{?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}?$/;

/**
 * Emit a `service_install_revoked` PE for a user-initiated Bitbucket
 * disconnect. Best-effort (returns null on failure): the install row mutated
 * by revokeOwnedServiceInstalls is the source of truth; this is the
 * audit-trail PE. Shared by this router's own revoke route and the
 * cross-provider wallet-auth revoke in routes/witnesses-installs.ts so the
 * emission site stays in this file (which the pinned policy-matrix emitter
 * inventory names).
 */
export async function emitBitbucketInstallRevokedPE(
  deps: AgentBankDeps,
  userId: string,
  installationId: string,
): Promise<string | null> {
  try {
    const { peId } = await generatePE(deps, {
      walletId: userId,
      agentId: userId,
      actorAddress: '',
      actionType: 'service_install_revoked',
      metadata: { provider: PROVIDER, installation_id: installationId },
    });
    return peId;
  } catch (err) {
    console.warn('[BitbucketWitness] revoked PE emission failed:', err);
    return null;
  }
}

/** Test seam: how the deploy key is tried against the forge (default: the SSH probe in forge-deploy-key.ts). */
export interface WitnessesBitbucketRouterOptions {
  runProbe?: ProbeRunner;
  now?: () => number;
  /** Test seam: how the relay reads the repository through the provider's API (default: forge-commit-confirmation.ts). */
  probeRepo?: RepoProbeFn;
  /** Test seam: how a read token's owner is read from the forge (default: forge-identity.ts). */
  proveIdentity?: ProveIdentityFn;
  /** Test seam: the heads snapshot read with the registration's key (default: `git ls-remote`, off when `runProbe` is injected). */
  listRefs?: RefLister | null;
  /** Test seam: the heads snapshot read from Bitbucket's API (default: its `/refs`, off when `runProbe` is injected). */
  readRefHeads?: ((projectPath: string, repoUuid: string) => Promise<string[] | null>) | null;
}

/**
 * Answer 500 for a handler that throws, instead of leaving the request open:
 * an unanswered request holds its connection until the server's deadline.
 */
function answering(handler: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response): void => {
    handler(req, res).catch((err: unknown) => {
      console.error('[BitbucketWitness] route failed:', err instanceof Error ? err.message : 'unknown error');
      if (!res.headersSent) res.status(500).json({ error: 'internal_error' });
    });
  };
}

export function createWitnessesBitbucketRouter(deps: AgentBankDeps, options: WitnessesBitbucketRouterOptions = {}): Router {
  const router = Router();
  const config = loadBitbucketAppConfig();
  const authenticateDevice = createDeviceAuthMiddleware(deps.db);
  const authenticateWalletOwner = createWalletOwnerAuthMiddleware({
    db: deps.db,
    cache: deps.cache,
  });

  const now = options.now ?? Date.now;

  /** The repository id from the body, or null after answering 400. */
  function parseInstallationId(req: Request, res: Response): string | null {
    const repoUuidRaw = (req.body as Record<string, unknown> | undefined)?.repo_uuid;
    const candidate = typeof repoUuidRaw === 'string' ? repoUuidRaw.trim() : null;
    if (!candidate || !REPO_UUID_RE.test(candidate)) {
      res.status(400).json({ error: 'invalid_repo_uuid' });
      return null;
    }
    return normalizeRepoUuid(candidate);
  }

  /**
   * An ACTIVE registration that proved control of this path holds it: no other
   * wallet can register it. The repository id a registrant names holds nothing —
   * it is not proven, so two registrations may name the same id; each is
   * keyed by the path it proved, and a delivery must carry both.
   */
  async function heldByAnotherProvenWallet(userId: string, projectPath: string): Promise<boolean> {
    const existing = await getProvenServiceInstallByProjectPath(deps.db, PROVIDER, projectPath);
    return existing !== null && existing.revoked_at === null && existing.user_id !== userId;
  }

  /** Step 1 (both auth variants): a fresh deploy key for this wallet and repository. */
  async function beginForUser(userId: string, req: Request, res: Response): Promise<Response> {
    const installationId = parseInstallationId(req, res);
    if (installationId === null) return res;
    const attempt = await beginDeployKeyAttempt(deps.db, {
      walletId: userId,
      provider: PROVIDER,
      installationId,
      now: now(),
    });
    return res.status(200).json({
      repo_uuid: installationId,
      public_key: attempt.publicKey,
      key_fingerprint: attempt.keyFingerprint,
      expires_at: attempt.expiresAt,
      instructions: deployKeyInstructions(PROVIDER),
    });
  }

  /**
   * Step 2 (both auth variants): prove the deploy key reads the named path,
   * then register. The same wallet registering again keeps its webhook secret.
   */
  async function verifyForUser(userId: string, req: Request, res: Response): Promise<Response> {
    const installationId = parseInstallationId(req, res);
    if (installationId === null) return res;
    const projectPath = normalizeProjectPath(PROVIDER, (req.body as Record<string, unknown> | undefined)?.project_path);
    if (projectPath === null) {
      return res.status(400).json({ error: 'invalid_project_path' });
    }
    if (await heldByAnotherProvenWallet(userId, projectPath)) {
      return res.status(409).json({ error: 'repo_already_linked' });
    }

    const verified = await verifyDeployKeyAttempt(deps.db, {
      walletId: userId,
      provider: PROVIDER,
      installationId,
      projectPath,
      ...(options.runProbe ? { runner: options.runProbe } : {}),
      ...(options.listRefs !== undefined ? { listRefs: options.listRefs } : {}),
      now,
    });
    if (!verified.ok) {
      return res.status(httpStatusForVerifyFailure(verified.reason)).json({ error: verified.reason });
    }

    const existing = await getProvenServiceInstallByProjectPath(deps.db, PROVIDER, projectPath);
    const heldByOther = existing !== null && existing.revoked_at === null && existing.user_id !== userId;
    let created: Awaited<ReturnType<typeof createServiceInstall>>;
    try {
      created = await createServiceInstall(deps.db, {
        user_id: userId,
        provider: PROVIDER,
        installation_id: installationId,
        control_proof: verified.proof,
      });
    } catch (err) {
      // Two wallets verifying at once: the transactional guard inside
      // createServiceInstall decides.
      if (err instanceof ServiceInstallOwnedByOtherUserError) {
        return res.status(409).json({ error: 'repo_already_linked' });
      }
      throw err;
    }
    const { doc, secretIssued } = created;
    // Pushes mint only after the provider confirms each commit. A public
    // repository needs nothing; a private one needs the owner's read token.
    const visibility = await recordRepoVisibility(deps.db, doc, options.probeRepo);
    const readAccessRequired = visibility !== 'public';
    // The relay's own record of the repository's heads starts now: what a later push
    // introduced is measured against it, never against the delivery's word. Read
    // with the registration's key, or (a public repository) from Bitbucket's API.
    // Without it the repository's pushes are held until a read token gives one.
    const readHeads = options.readRefHeads !== undefined ? options.readRefHeads
      : options.runProbe ? null
        : async (path: string, uuid: string) => {
          const answer = await fetchBitbucketRefHeads({ provider: PROVIDER, installationId: uuid, projectPath: path }, null);
          return answer.status === 'listed' ? answer.heads : null;
        };
    let snapshotRecorded = false;
    try {
      const sshHeads = verified.refHeads ?? null;
      const heads = sshHeads ?? (visibility === 'public' && readHeads !== null ? await readHeads(projectPath, installationId) : null);
      if (heads !== null) {
        const written = await recordBitbucketRefSnapshot(deps.db, {
          projectPath, repoUuid: installationId, heads, source: sshHeads !== null ? 'registration_ssh' : 'api', nowMs: now(),
        });
        snapshotRecorded = written !== 'full';
      }
    } catch (err) {
      console.warn('[BitbucketWitness] ref snapshot not recorded:', err instanceof Error ? err.message : 'unknown');
    }

    let peId: string | null = null;
    if (!existing || heldByOther) {
      try {
        const { peId: id } = await generatePE(deps, {
          walletId: userId,
          agentId: userId,
          actorAddress: '',
          actionType: 'service_install_created',
          metadata: { provider: PROVIDER, installation_id: installationId },
        });
        peId = id;
      } catch {
        // PE emission is best-effort; the install row is the source of truth.
      }
    }
    const removeKey = 'The relay has deleted its private key. Remove the deploy key from the repository now; it is never used again.';
    // The per-install secret is disclosed ONCE — on the call that minted it
    // (pitfall #26 pattern). Rotation = revoke, then register again.
    return res.status(200).json({
      linked: true,
      control_proven: true,
      repo_uuid: installationId,
      project_path: projectPath,
      pe_id: peId,
      webhook_secret: secretIssued ? doc.webhook_secret : null,
      webhook_secret_already_issued: !secretIssued,
      repo_visibility: visibility,
      // A repository earns from pushes only once the relay holds its heads snapshot.
      read_access_required: readAccessRequired || !snapshotRecorded,
      ref_snapshot_recorded: snapshotRecorded,
      read_access: readAccessInstructions(PROVIDER),
      setup: secretIssued
        ? 'In your Bitbucket repository: Repository settings > Webhooks > Add webhook. URL: '
          + 'https://api.provian.ai/v1/witnesses/bitbucket/webhook — Secret: the webhook_secret '
          + 'above (shown only this once) — Triggers: Repository push + Pull request merged. '
          + removeKey
        : 'Secret already issued for this repository. To rotate: POST '
          + `/v1/witnesses/bitbucket/installs/${installationId}/revoke, then register again. `
          + removeKey,
    });
  }

  function configured(res: Response): boolean {
    if (config.enabled && config.webhookSecret) return true;
    res.status(503).json({ error: 'bitbucket_webhook_not_configured' });
    return false;
  }

  /** Registration is begin + verify; the single-call form names that. */
  function registrationMoved(res: Response): Response {
    return res.status(400).json({
      error: 'deploy_key_proof_required',
      hint: 'Register in two steps: POST /v1/witnesses/bitbucket/installs/begin with { repo_uuid }, add the returned '
        + 'public_key to the repository as a deploy key, then POST /v1/witnesses/bitbucket/installs/verify with '
        + '{ repo_uuid, project_path } (wallet auth: /v1/witnesses/bitbucket/wallet/installs/begin and /verify).',
    });
  }

  function deviceOwner(req: Request, res: Response): string | null {
    const userId = req.device?.owner_wallet_id;
    if (!userId) {
      res.status(401).json({ error: 'no_device_owner' });
      return null;
    }
    return userId;
  }

  /** POST /bitbucket/installs/begin - DeviceKey auth, body { repo_uuid }. */
  router.post('/bitbucket/installs/begin', authenticateDevice, answering(async (req: Request, res: Response) => {
    if (!configured(res)) return res;
    const userId = deviceOwner(req, res);
    return userId === null ? res : beginForUser(userId, req, res);
  }));

  /**
   * POST /bitbucket/installs/verify - DeviceKey auth, body { repo_uuid, project_path }.
   * Registers the repository under the caller's wallet so inbound webhook
   * deliveries for it attribute to them. Emits service_install_created on first
   * registration.
   */
  router.post('/bitbucket/installs/verify', authenticateDevice, answering(async (req: Request, res: Response) => {
    if (!configured(res)) return res;
    const userId = deviceOwner(req, res);
    return userId === null ? res : verifyForUser(userId, req, res);
  }));

  /**
   * POST /bitbucket/wallet/installs/begin and /verify - wallet auth. The phone's
   * variants (it has no DeviceKey identity): same id space, same proof, same
   * one-time webhook_secret disclosure, same hijack guard.
   */
  router.post('/bitbucket/wallet/installs/begin', authenticateWalletOwner, answering(async (req: Request, res: Response) => {
    if (!configured(res)) return res;
    return beginForUser(req.walletOwnerId as string, req, res);
  }));
  router.post('/bitbucket/wallet/installs/verify', authenticateWalletOwner, answering(async (req: Request, res: Response) => {
    if (!configured(res)) return res;
    return verifyForUser(req.walletOwnerId as string, req, res);
  }));

  router.post('/bitbucket/installs', authenticateDevice, answering(async (_req: Request, res: Response) => registrationMoved(res)));
  router.post('/bitbucket/wallet/installs', authenticateWalletOwner, answering(async (_req: Request, res: Response) => registrationMoved(res)));

  /**
   * GET /bitbucket/installs - DeviceKey auth. Lists the caller's linked
   * Bitbucket repositories (active and revoked).
   */
  router.get('/bitbucket/installs', authenticateDevice, answering(async (req: Request, res: Response) => {
    const userId = req.device?.owner_wallet_id;
    if (!userId) {
      return res.status(401).json({ error: 'no_device_owner' });
    }
    const cursor = decodeKeysetCursor(req.query.cursor);
    if (req.query.cursor !== undefined && (!cursor || cursor.sortValue !== 0)) {
      return res.status(400).json({ error: 'Invalid cursor' });
    }
    const { installs, next_cursor } = await readServiceInstallPage(deps.db, userId, { provider: PROVIDER, cursor: cursor ?? undefined });
    if (next_cursor && req.query.page !== '1' && !cursor) {
      return res.status(426).json({ error: 'Update Provian to see your full installation history' });
    }
    return res.status(200).json({
      installs: await Promise.all(installs
        .map(async (i) => ({
          installation_id: i.installation_id,
          project_path: installControlProven(i) ? i.control_proof?.project_path ?? null : null,
          installed_at: i.installed_at,
          revoked_at: i.revoked_at ?? null,
          control_proven: installControlProven(i),
          ...await readAccessViewWithSnapshot(deps.db, i),
        }))),
      ...(req.query.page === '1' || cursor ? { next_cursor } : {}),
    });
  }));

  /**
   * POST /bitbucket/installs/:installation_id/revoke - DeviceKey auth. Caller
   * must own the install. Sets revoked_at; the webhook handler then returns
   * 410 for that repo. Idempotent on an already-revoked install.
   */
  router.post(
    '/bitbucket/installs/:installation_id/revoke',
    authenticateDevice,
    answering(async (req: Request, res: Response) => {
      const installationId = req.params.installation_id;
      if (!installationId) {
        return res.status(400).json({ error: 'missing_installation_id' });
      }
      if (!isUsableInstallationId(installationId)) {
        return res.status(404).json({ error: 'install_not_found' });
      }
      const userId = req.device?.owner_wallet_id;
      if (!userId) {
        return res.status(401).json({ error: 'no_device_owner' });
      }
      // Owner-scoped: only the caller's own installs with this id, wherever
      // they are keyed. 404 (not 403) so a probe can't enumerate other users'.
      const { found, revoked } = await revokeOwnedServiceInstalls(deps.db, userId, PROVIDER, installationId);
      if (!found) {
        return res.status(404).json({ error: 'install_not_found' });
      }
      if (revoked === 0) {
        return res.status(200).json({ revoked: true, idempotent: true });
      }
      const peId = await emitBitbucketInstallRevokedPE(deps, userId, installationId);
      return res.status(200).json({ revoked: true, pe_id: peId });
    }),
  );

  /**
   * POST /bitbucket/installs/:installation_id/read-token - DeviceKey auth, body
   * { token }. The owner's read-only token for a private repository, which the
   * relay uses only to confirm that a delivered commit exists. Checked against
   * api.bitbucket.org before it is stored; sealed at rest; never returned.
   */
  router.post(
    '/bitbucket/installs/:installation_id/read-token',
    authenticateDevice,
    answering(async (req: Request, res: Response) => {
      const userId = deviceOwner(req, res);
      if (userId === null) return res;
      const result = await setInstallReadToken(deps.db, {
        userId,
        provider: PROVIDER,
        installationId: String(req.params.installation_id ?? ''),
        token: (req.body as Record<string, unknown> | undefined)?.token,
        nowMs: now(),
        ...(options.probeRepo ? { probe: options.probeRepo } : {}),
        ...(options.proveIdentity ? { proveIdentity: options.proveIdentity } : {}),
      });
      return res.status(result.status).json(result.body);
    }),
  );

  /** DELETE /bitbucket/installs/:installation_id/read-token - DeviceKey auth. Removes the read token. */
  router.delete(
    '/bitbucket/installs/:installation_id/read-token',
    authenticateDevice,
    answering(async (req: Request, res: Response) => {
      const userId = deviceOwner(req, res);
      if (userId === null) return res;
      const result = await clearInstallReadToken(deps.db, {
        userId,
        provider: PROVIDER,
        installationId: String(req.params.installation_id ?? ''),
      });
      return res.status(result.status).json(result.body);
    }),
  );

  /**
   * POST /bitbucket/webhook - no auth middleware; the handler verifies the
   * X-Hub-Signature HMAC itself (verify-before-parse). rawBody is captured by
   * the express.json() verify hook in server.ts.
   */
  router.post('/bitbucket/webhook', answering(async (req: Request, res: Response) => {
    const rawBody = typeof req.rawBody === 'string' ? req.rawBody : '';
    const result = await handleBitbucketWebhook(deps, {
      rawBody,
      signatureHeader: req.header('X-Hub-Signature') ?? undefined,
      eventKey: req.header('X-Event-Key') ?? undefined,
      deliveryId: req.header('X-Request-UUID') ?? undefined,
      config,
    });
    res.status(result.status).json(result.body);
  }));

  return router;
}
