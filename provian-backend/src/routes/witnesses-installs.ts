/**
 * Cross-provider service-install reads + revoke for the PHONE (wallet auth).
 *
 * B3 : the mobile Earn tab's forge connect flow needs "list my
 * connected forges" and "disconnect one" under the app's own auth. The
 * per-provider routers expose these under DeviceKey auth only (CLI/daemon);
 * the phone has no DeviceKey identity, so this router is the wallet-auth
 * counterpart. One list call serves all three providers so the Earn hub
 * resolves per-surface status with a single request.
 *
 * Mounted by server.ts at `/v1/witnesses` so the full paths are
 * `GET /v1/witnesses/installs` and
 * `POST /v1/witnesses/installs/:provider/:installation_id/revoke`.
 *
 * Deliberately config-independent: listing and revoking already-recorded
 * installs works whether or not new connects are currently enabled (same
 * stance as GET /github/installs). Registration stays in the per-provider
 * routers because it needs each provider's config gate and one-time-secret
 * response shape.
 *
 * MASKING INVARIANT (B2,): list responses use explicit field
 * mapping and must NEVER include `webhook_secret` the per-install secret
 * is disclosed exactly once, by the registration response that minted it.
 */

import { Router, type Request, type Response } from 'express';
import { decodeKeysetCursor } from '../core/pagination/keyset-cursor';
import type { AgentBankDeps } from '../core/agent-bank/types';
import {
  readServiceInstallPage,
  installControlProven,
  installForgeAccountScope,
  revokeOwnedServiceInstalls,
  type ServiceInstallProvider,
} from '../core/witnesses/service-installs';
import { emitServiceInstallRevokedPE } from '../core/witnesses/github-connect';
import {
  clearInstallReadToken,
  readAccessView,
  readAccessViewWithSnapshot,
  setInstallReadToken,
  type ProveIdentityFn,
  type RepoProbeFn,
} from '../core/witnesses/forge-read-access';
import { createWalletOwnerAuthMiddleware } from './middleware/wallet-owner-auth';
import { emitBitbucketInstallRevokedPE } from './witnesses-bitbucket';
import { emitGitLabInstallRevokedPE } from './witnesses-gitlab';

const PROVIDERS: readonly ServiceInstallProvider[] = ['github', 'gitlab', 'bitbucket'];

function isProvider(value: unknown): value is ServiceInstallProvider {
  return typeof value === 'string' && (PROVIDERS as readonly string[]).includes(value);
}

/** Test seam: how the relay reads a repository through the provider's API. */
export interface WitnessesInstallsRouterOptions {
  probeRepo?: RepoProbeFn;
  /** Test seam: how a read token's owner is read from the forge (default: forge-identity.ts). */
  proveIdentity?: ProveIdentityFn;
  now?: () => number;
}

export function createWitnessesInstallsRouter(
  deps: AgentBankDeps,
  options: WitnessesInstallsRouterOptions = {},
): Router {
  const router = Router();
  const authenticateWalletOwner = createWalletOwnerAuthMiddleware({
    db: deps.db,
    cache: deps.cache,
  });

  /**
   * GET /installs - Wallet auth. Lists the caller's service installs across
   * ALL providers (active and revoked; revoked rows carry a non-null
   * `revoked_at` so the client can render history). An empty list is a
   * normal 200.
   */
  router.get('/installs', authenticateWalletOwner, async (req: Request, res: Response) => {
    const userId = req.walletOwnerId as string;
    const cursor = decodeKeysetCursor(req.query.cursor);
    if (req.query.cursor !== undefined && (!cursor || cursor.sortValue !== 0)) {
      return res.status(400).json({ error: 'Invalid cursor' });
    }
    try {
      const { installs, next_cursor } = await readServiceInstallPage(deps.db, userId, { cursor: cursor ?? undefined });
      if (next_cursor && req.query.page !== '1' && !cursor) {
        return res.status(426).json({ error: 'Update Provian to see your full installation history' });
      }
      return res.status(200).json({
        installs: await Promise.all(installs.map(async (i) => ({
          ...(req.query.page === '1' || cursor ? { install_row_id: i.install_row_id } : {}),
          provider: i.provider,
          installation_id: i.installation_id,
          installed_at: i.installed_at,
          revoked_at: i.revoked_at ?? null,
          // This scope lets the owner list contributor mappings for this installation.
          forge_account_id: installForgeAccountScope(i),
          forge_account_login: i.forge_account_login ?? null,
          control_proven: installControlProven(i),
          ...await readAccessViewWithSnapshot(deps.db, i),
        }))),
        ...(req.query.page === '1' || cursor ? { next_cursor } : {}),
      });
    } catch (error) {
      console.warn('[Witnesses] Installation history unavailable', error);
      return res.status(503).json({ error: 'Installation history temporarily unavailable' });
    }
  });

  /**
   * POST /installs/:provider/:installation_id/revoke - Wallet auth. Caller
   * must own the install. Sets revoked_at and emits a
   * service_install_revoked PE carrying the correct provider. Idempotent on
   * an already-revoked install. Wallet-auth counterpart of the per-provider
   * DeviceKey revoke routes; rotation for gitlab/bitbucket per-install
   * secrets is revoke + re-register.
   */
  router.post(
    '/installs/:provider/:installation_id/revoke',
    authenticateWalletOwner,
    async (req: Request, res: Response) => {
      const provider = req.params.provider;
      if (!isProvider(provider)) {
        return res.status(400).json({ error: 'invalid_provider' });
      }
      const installationId = req.params.installation_id;
      if (!installationId) {
        return res.status(400).json({ error: 'missing_installation_id' });
      }
      const userId = req.walletOwnerId as string;
      // Owner-scoped: only the caller's own installs with this id, wherever
      // they are keyed (a proven gitlab/bitbucket install is keyed by its
      // path). 404 (not 403) so a probe can't enumerate other users' installs.
      const { found, revoked } = await revokeOwnedServiceInstalls(deps.db, userId, provider, installationId);
      if (!found) {
        return res.status(404).json({ error: 'install_not_found' });
      }
      if (revoked === 0) {
        return res.status(200).json({ revoked: true, idempotent: true });
      }
      // Best-effort per-provider emitters (null on failure — the install row
      // is the source of truth). The emission sites deliberately live in each
      // provider's own module: those are the files the pinned policy-matrix
      // emitter inventory names, so this router must not carry its own
      // action-type literal.
      const peId =
        provider === 'github'
          ? await emitServiceInstallRevokedPE(deps, userId, installationId)
          : provider === 'gitlab'
            ? await emitGitLabInstallRevokedPE(deps, userId, installationId)
            : await emitBitbucketInstallRevokedPE(deps, userId, installationId);
      return res.status(200).json({ revoked: true, pe_id: peId });
    },
  );

  /**
   * POST /installs/:provider/:installation_id/read-token - Wallet auth, body
   * { token }. GitLab/Bitbucket only: the owner's read-only token for a
   * private repository, which the relay uses only to confirm that a delivered
   * commit exists. Checked with the provider before it is stored; sealed at
   * rest; never returned or logged. Sending a new token replaces the old one.
   */
  router.post(
    '/installs/:provider/:installation_id/read-token',
    authenticateWalletOwner,
    async (req: Request, res: Response) => {
      const provider = req.params.provider;
      if (provider !== 'gitlab' && provider !== 'bitbucket') {
        return res.status(400).json({ error: 'invalid_provider' });
      }
      try {
        const result = await setInstallReadToken(deps.db, {
          userId: req.walletOwnerId as string,
          provider,
          installationId: String(req.params.installation_id ?? ''),
          token: (req.body as Record<string, unknown> | undefined)?.token,
          nowMs: (options.now ?? Date.now)(),
          ...(options.probeRepo ? { probe: options.probeRepo } : {}),
        ...(options.proveIdentity ? { proveIdentity: options.proveIdentity } : {}),
        });
        return res.status(result.status).json(result.body);
      } catch {
        return res.status(500).json({ error: 'internal_error' });
      }
    },
  );

  /** DELETE /installs/:provider/:installation_id/read-token - Wallet auth. Removes the read token. */
  router.delete(
    '/installs/:provider/:installation_id/read-token',
    authenticateWalletOwner,
    async (req: Request, res: Response) => {
      const provider = req.params.provider;
      if (provider !== 'gitlab' && provider !== 'bitbucket') {
        return res.status(400).json({ error: 'invalid_provider' });
      }
      try {
        const result = await clearInstallReadToken(deps.db, {
          userId: req.walletOwnerId as string,
          provider,
          installationId: String(req.params.installation_id ?? ''),
        });
        return res.status(result.status).json(result.body);
      } catch {
        return res.status(500).json({ error: 'internal_error' });
      }
    },
  );

  return router;
}
