/**
 * Read access for provider confirmation (GitLab / Bitbucket).
 *
 * A push from these forges mints only after the provider confirms the commit
 * exists in the registered repository (forge-commit-confirmation.ts). A public
 * repository needs nothing. For a private one the owner gives the relay a
 * read-only token; these helpers check it against the provider, seal it onto
 * the owner's install, and remove it. The token is never echoed in any answer
 * and never logged. Shared by the per-provider (DeviceKey) routers and the
 * phone's wallet-auth router so the rule lives in one place.
 */

import type { Firestore } from 'firebase-admin/firestore';
import {
  getOwnedActiveProvenInstall,
  installControlProven,
  updateProvenInstallReadAccess,
  type ServiceInstallDocument,
} from './service-installs';
import {
  fetchBitbucketRefHeads,
  installHasReadToken,
  isPlausibleReadToken,
  probeForgeRepo,
  sealForgeReadToken,
  type ForgeConfirmProvider,
  type ForgeRepoRef,
  type RepoProbe,
} from './forge-commit-confirmation';
import { proveForgeIdentity } from './forge-identity';
import { readBitbucketRefHeads, recordBitbucketRefSnapshot } from './bitbucket-ref-heads';

export type RepoProbeFn = (repo: ForgeRepoRef, token: string | null) => Promise<RepoProbe>;
export type ProveIdentityFn = typeof proveForgeIdentity;

export interface ReadAccessAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export type RepoVisibility = 'public' | 'private' | 'unknown';

/** What a probe without credentials says about a repository's visibility. */
export function visibilityOf(probe: RepoProbe): RepoVisibility {
  if (probe.status === 'readable') return 'public';
  if (probe.status === 'access_required') return 'private';
  return 'unknown';
}

/** The read-access fields every install view carries. Never the token. */
export function readAccessView(install: ServiceInstallDocument, refSnapshotRecorded?: boolean): Record<string, unknown> {
  if (install.provider !== 'gitlab' && install.provider !== 'bitbucket') return {};
  const visibility = install.repo_visibility ?? null;
  const tokenSet = installHasReadToken(install);
  // Bitbucket: a repository earns from pushes only once the relay holds its heads
  // snapshot; read access (a token) is how a repository without one gets it.
  const snapshotMissing = install.provider === 'bitbucket' && refSnapshotRecorded === false;
  return {
    repo_visibility: visibility,
    read_token_set: tokenSet,
    read_access_required: installControlProven(install) && ((visibility !== 'public' && !tokenSet) || snapshotMissing),
    ...(install.provider === 'bitbucket' && refSnapshotRecorded !== undefined ? { ref_snapshot_recorded: refSnapshotRecorded } : {}),
  };
}

/** The read-access view of each install, with whether the relay holds each Bitbucket repository's heads. */
export async function readAccessViewWithSnapshot(
  db: Firestore,
  install: ServiceInstallDocument,
): Promise<Record<string, unknown>> {
  if (install.provider !== 'bitbucket' || !installControlProven(install)) return readAccessView(install);
  const path = install.control_proof?.project_path;
  if (typeof path !== 'string') return readAccessView(install);
  try {
    return readAccessView(install, (await readBitbucketRefHeads(db, path, install.installation_id)) !== null);
  } catch {
    return readAccessView(install);
  }
}

export function readAccessInstructions(provider: ForgeConfirmProvider): string {
  return provider === 'gitlab'
    ? 'Pushes mint only after GitLab confirms the commit exists in this project. For a private project, '
      + 'give the relay read access: create a project access token (role Reporter, scope read_api or '
      + 'read_repository) and send it to the read-token route. The relay uses it only to confirm commits, '
      + 'stores it encrypted, and never shows it again. Until then, pushes record and wait.'
    : 'Pushes mint only after Bitbucket confirms the commit exists in this repository. For a private '
      + 'repository, give the relay read access: create a repository access token with the repository:read '
      + 'scope (or use username:app_password with read access) and send it to the read-token route. The relay '
      + 'uses it only to confirm commits and to read the repository\'s branch and tag heads, stores it encrypted, '
      + 'and never shows it again. A repository whose heads the relay has not read does not earn from its '
      + 'pushes: they are not counted, now or later.';
}

function repoOf(install: ServiceInstallDocument): ForgeRepoRef | null {
  if ((install.provider !== 'gitlab' && install.provider !== 'bitbucket') || !installControlProven(install)) return null;
  const path = install.control_proof?.project_path;
  if (typeof path !== 'string') return null;
  return { provider: install.provider, installationId: install.installation_id, projectPath: path };
}

/**
 * After a registration: read the repository without credentials and record
 * whether it is public. Best-effort; a failed write leaves `unknown`.
 */
export async function recordRepoVisibility(
  db: Firestore,
  install: ServiceInstallDocument,
  probe: RepoProbeFn = probeForgeRepo,
): Promise<RepoVisibility> {
  const repo = repoOf(install);
  if (repo === null) return 'unknown';
  let visibility: RepoVisibility;
  try {
    visibility = visibilityOf(await probe(repo, null));
  } catch {
    visibility = 'unknown';
  }
  try {
    await updateProvenInstallReadAccess(db, repo.provider, repo.projectPath,
      { userId: install.user_id, installationId: install.installation_id }, { repo_visibility: visibility });
  } catch {
    // The visibility is advisory; confirmation asks the provider every time.
  }
  return visibility;
}

/** Check a read token against the provider, then seal it onto the caller's install. */
export async function setInstallReadToken(
  db: Firestore,
  params: {
    readonly userId: string;
    readonly provider: ForgeConfirmProvider;
    readonly installationId: string;
    readonly token: unknown;
    readonly nowMs: number;
    readonly probe?: RepoProbeFn;
    /** Test seam: how the token's owner is read from the forge (default: forge-identity.ts). */
    readonly proveIdentity?: ProveIdentityFn;
    /** Test seam: a Bitbucket repository's heads read with the token (default: its `/refs`, off when `probe` is injected). */
    readonly readRefHeads?: ((repo: ForgeRepoRef, token: string) => Promise<string[] | null>) | null;
  },
): Promise<ReadAccessAnswer> {
  if (!isPlausibleReadToken(params.token)) {
    return { status: 400, body: { error: 'invalid_read_token' } };
  }
  const install = await getOwnedActiveProvenInstall(db, params.userId, params.provider, params.installationId);
  const repo = install === null ? null : repoOf(install);
  if (install === null || repo === null) {
    return { status: 404, body: { error: 'install_not_found' } };
  }
  let probe: RepoProbe;
  try {
    probe = await (params.probe ?? probeForgeRepo)(repo, params.token);
  } catch {
    probe = { status: 'unavailable', reason: 'repository_lookup_failed' };
  }
  if (probe.status === 'access_required') {
    return { status: 400, body: { error: 'read_token_rejected' } };
  }
  if (probe.status !== 'readable') {
    return { status: 503, body: { error: 'forge_unavailable' } };
  }
  const written = await updateProvenInstallReadAccess(db, repo.provider, repo.projectPath,
    { userId: params.userId, installationId: params.installationId },
    { read_token_sealed: sealForgeReadToken(repo.provider, repo.projectPath, params.token), read_token_set_at: params.nowMs });
  if (!written) return { status: 404, body: { error: 'install_not_found' } };
  // A Bitbucket repository the relay holds no heads for (registered before it kept
  // them, or a private one) gets its snapshot now, with the token just given:
  // until then its pushes are held. An existing record only gains heads.
  if (repo.provider === 'bitbucket') {
    const readHeads = params.readRefHeads !== undefined ? params.readRefHeads
      : params.probe ? null
        : async (target: ForgeRepoRef, token: string) => {
          const answer = await fetchBitbucketRefHeads(target, token);
          return answer.status === 'listed' ? answer.heads : null;
        };
    try {
      const existing = await readBitbucketRefHeads(db, repo.projectPath, repo.installationId);
      const heads = existing === null && readHeads !== null ? await readHeads(repo, params.token) : null;
      if (heads !== null) {
        await recordBitbucketRefSnapshot(db, {
          projectPath: repo.projectPath, repoUuid: repo.installationId, heads, source: 'api', nowMs: params.nowMs,
        });
      }
    } catch (err) {
      console.warn('[ForgeReadAccess] ref snapshot not recorded:', err instanceof Error ? err.message : 'unknown');
    }
  }
  // When the token is the owner's own personal token, the forge also says whose
  // account it is: that proves the owner's identity, so the owner's own commits
  // in their projects credit them. A project or repository token answers as no
  // person and proves nothing. Best-effort: the read access stands either way.
  let identityProven = false;
  try {
    const proof = await (params.proveIdentity ?? proveForgeIdentity)(db, {
      provider: repo.provider, walletId: params.userId, token: params.token, nowMs: params.nowMs,
    });
    identityProven = proof.ok;
  } catch {
    identityProven = false;
  }
  return {
    status: 200,
    body: { read_token_set: true, installation_id: params.installationId, identity_proven: identityProven },
  };
}

/** Remove the caller's read token. Idempotent. */
export async function clearInstallReadToken(
  db: Firestore,
  params: { readonly userId: string; readonly provider: ForgeConfirmProvider; readonly installationId: string },
): Promise<ReadAccessAnswer> {
  const install = await getOwnedActiveProvenInstall(db, params.userId, params.provider, params.installationId);
  const repo = install === null ? null : repoOf(install);
  if (install === null || repo === null) {
    return { status: 404, body: { error: 'install_not_found' } };
  }
  const written = await updateProvenInstallReadAccess(db, repo.provider, repo.projectPath,
    { userId: params.userId, installationId: params.installationId },
    { read_token_sealed: null, read_token_set_at: null });
  if (!written) return { status: 404, body: { error: 'install_not_found' } };
  return { status: 200, body: { read_token_set: false, installation_id: params.installationId } };
}
