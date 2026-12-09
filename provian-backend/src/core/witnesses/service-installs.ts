/**
 * Witness 3 - Service Installs (Tier A custody, no stored credential).
 *
 * Stores the non-sensitive pointer "user X connected install Y on service Z"
 * for Tier A push-with-signature connectors (e.g. a user-installed GitHub
 * App that pushes signed webhooks to the relay).
 *
 * **Custody invariant (the design requires PER-INSTALL
 * SECRETS).** This collection holds NO access token, NO refresh token, and
 * NO OAuth scopes — nothing that can read from or act on the connected
 * service. It DOES hold, for the self-serve webhook providers (gitlab /
 * bitbucket), a Provian-MINTED per-install `webhook_secret` the token the
 * repo owner pastes into their forge's webhook settings so INBOUND
 * deliveries can be verified. That secret is an inbound-delivery
 * authenticator for Provian's receiver, not a forge credential — its
 * compromise lets an attacker forge deliveries FOR THAT ONE INSTALL only
 * (the invariant: forge-scope = own install), never read anything
 * from the service. It is stored plaintext for the same reason webhook
 * subscription HMAC secrets are (pitfall #26): the receiver needs the raw
 * value to verify. GitHub installs carry NO per-install secret — the
 * GitHub App model verifies deliveries with the App-level secret that is
 * never distributed to repo owners.
 *
 * ONE read credential, for one purpose. A GitLab or Bitbucket push mints
 * only after the relay confirms through the provider's API that the commits it
 * names exist in the repository it names (core/witnesses/forge-commit-
 * confirmation.ts). A public repository needs nothing for that. For a private
 * one the owner may give the relay a READ-ONLY token, which is held here as
 * `read_token_sealed`: AES-256-GCM ciphertext bound to the provider and the
 * proven path, never returned by any route, never logged, replaceable and
 * removable by the owner, and discarded when the install is revoked or changes
 * owner. It is used for nothing but the commit-existence check: the relay never
 * polls the service, never reads code, and never acts on the repository. Any
 * other read-capable credential (refresh tokens, write scopes, polling) is out
 * of bounds here.
 *
 * CONSUMED (A10, this docblock previously said "not mounted by any
 * route yet", which went stale when the receivers landed): the GitHub,
 * GitLab and Bitbucket witness routers (`routes/witnesses-*.ts`) import this
 * module for install registration and per-delivery resolution.
 *
 * Doc id convention: a github install lives at `{provider}_{installation_id}`.
 * A gitlab/bitbucket install that proved control lives at the key of its
 * PROVEN project path (`{provider}@path_{sha256(path)}`): the registrant
 * names the project id, but only the path is proven, so only the path may
 * hold a project. The id is recorded on the row and every delivery must carry
 * it. Rows at `{provider}_{installation_id}` for gitlab/bitbucket are earlier
 * registrations; they authenticate no delivery and hold nothing.
 */

import * as crypto from 'crypto';
import { FieldPath, type Firestore } from 'firebase-admin/firestore';
import { encodeKeysetCursor, type KeysetCursor } from '../pagination/keyset-cursor';
import { privateOrderReady, readPrivateOrderPage } from '../provenance/private-order-query';
import { isPrivateFirestore } from '../provenance/private-store';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

/**
 * Supported Tier A providers. New providers are added by extension; each must
 * be a true push-with-signature surface (per-delivery signature verifiable
 * against an app-wide secret, no readable user credential stored).
 */
export type ServiceInstallProvider = 'github' | 'gitlab' | 'bitbucket';

/**
 * The complete on-disk shape. NO forge credential — see the file-level
 * custody invariant for what the per-install `webhook_secret` is and is not.
 */
export interface ServiceInstallDocument {
  /** Provian user / wallet that owns the installation. */
  user_id: string;
  /** Which connected service this install belongs to. */
  provider: ServiceInstallProvider;
  /** The opaque installation identifier issued by the service (e.g. GitHub installation_id). */
  installation_id: string;
  /** Unix ms when the install was recorded by the relay. */
  installed_at: number;
  /** Unix ms when the user revoked. Null/undefined while active. */
  revoked_at: number | null;
  /**
   * The Provian-minted per-install webhook verify secret
   * (gitlab/bitbucket only; github installs never carry one). Minted at
   * registration, returned ONCE by the /installs response, MASKED on every
   * list read, verified per-delivery by the receiver. Absent on legacy rows
   * registered before per-install secrets — those grandfather onto the app-wide secret until
   * re-registered.
   */
  webhook_secret?: string | null;
  /**
   * 2026-08-16 re-key: the STABLE forge account this install serves — for
   * github the GitHub account databaseId of `repository.owner`, stamped from
   * the first HMAC-verified delivery (stampServiceInstallForgeAccount; the
   * relay holds no GitHub App private key by design, so a signed
   * delivery is the only trustworthy source). Author mappings are scoped to
   * THIS id, not to the ephemeral wallet or installation_id, so a GitHub-side
   * uninstall/reinstall (which mints a NEW installation_id) or a wallet
   * re-point never orphans existing mappings. gitlab/bitbucket installs do
   * not need the stamp: their self-serve `installation_id` (project id /
   * repo uuid) IS the stable forge scope — see installForgeAccountScope.
   * Absent on a github install until its first verified delivery.
   */
  forge_account_id?: string | null;
  /** Display-only login for the stamped forge account (github only). */
  forge_account_login?: string | null;
  /**
   * gitlab/bitbucket only: the record that the registrant proved control of
   * the project at registration (see forge-deploy-key.ts): a deploy key the
   * relay generated was accepted on exactly this project path on the forge. It holds the
   * key's fingerprint, the proven path and the time — never the key. A row
   * without it authenticates no delivery into a PE: the receiver refuses it
   * until the project is registered again with proof.
   */
  control_proof?: ServiceInstallControlProof | null;
  /**
   * gitlab/bitbucket only: the owner's read-only token for a private
   * repository, sealed (see forge-commit-confirmation.ts `sealForgeReadToken`).
   * The relay uses it only to confirm that a delivered commit exists. Never
   * returned, never logged. Null or absent when none was given.
   */
  read_token_sealed?: string | null;
  /** Unix ms when the current read token was set. */
  read_token_set_at?: number | null;
  /**
   * gitlab/bitbucket only: what the relay saw when it read the repository
   * without credentials at registration. `private` (or `unknown`) means the
   * owner should give the relay read access so pushes can be confirmed.
   */
  repo_visibility?: 'public' | 'private' | 'unknown' | null;
}

/** How and when a registrant proved control of a self-serve project. */
export interface ServiceInstallControlProof {
  method: 'deploy_key';
  /** `SHA256:` fingerprint of the deploy key that read the project. */
  key_fingerprint: string;
  verified_at: number;
  /** The proven project path, lowercased: GitLab `group/project`, Bitbucket `workspace/repo`. */
  project_path: string;
}

const KEY_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;

/**
 * True when the install may turn deliveries into PEs. A GitHub install is
 * created by the GitHub App installation itself; a self-serve (gitlab /
 * bitbucket) install needs a recorded deploy-key proof. Anything else is
 * unknown, and unknown blocks.
 */
export function installControlProven(install: ServiceInstallDocument): boolean {
  if (!PER_INSTALL_SECRET_PROVIDERS.has(install.provider)) return true;
  const proof = install.control_proof;
  return typeof proof === 'object' && proof !== null
    && proof.method === 'deploy_key'
    && typeof proof.key_fingerprint === 'string' && KEY_FINGERPRINT_RE.test(proof.key_fingerprint)
    && typeof proof.verified_at === 'number' && Number.isFinite(proof.verified_at)
    && typeof proof.project_path === 'string' && proof.project_path.length > 0;
}

/**
 * True when a delivery's project path is the one the registration proved
 * (compared case-insensitively, as the forges route paths). The forge sends
 * the id and the path together; a delivery naming this install's id with any
 * other path — a renamed project included — is refused until re-registered.
 */
export function installProjectPathMatches(install: ServiceInstallDocument, deliveredPath: string): boolean {
  if (!installControlProven(install)) return false;
  const proven = (install.control_proof as ServiceInstallControlProof).project_path;
  return deliveredPath.trim().toLowerCase() === proven;
}

/**
 * Event-level dedup key. The future webhook verifier dedups inbound
 * deliveries by this triple before submitting a PE. Defined here as a
 * type so the dedup contract is co-located with the install record; no
 * logic uses it yet.
 */
export interface ServiceInstallEventDedupKey {
  user_id: string;
  provider: ServiceInstallProvider;
  event_id: string;
}

// -----------------------------------------------------------------------------
// Collection + doc-id helper
// -----------------------------------------------------------------------------

/** The Firestore collection of forge installs. Exported so the signer-identity-set
 * reads the same one rather than redeclaring the literal. */
export const SERVICE_INSTALLS_COLLECTION = 'service_installs';
const COLLECTION = SERVICE_INSTALLS_COLLECTION;

function docIdFor(provider: ServiceInstallProvider, installationId: string): string {
  return `${provider}_${installationId}`;
}

/**
 * Document id of a gitlab/bitbucket install by its proven project path. "@"
 * never appears in a usable installation id, so this id space cannot meet
 * `{provider}_{installation_id}`.
 */
function provenPathDocIdFor(provider: ServiceInstallProvider, projectPath: string): string {
  return `${provider}@path_${crypto.createHash('sha256').update(projectPath, 'utf8').digest('hex')}`;
}

/** The documents an install may live at: its id key, and its proven-path key when it has one. */
function candidateDocIds(install: ServiceInstallDocument): string[] {
  const ids = isUsableInstallationId(install.installation_id) ? [docIdFor(install.provider, install.installation_id)] : [];
  if (PER_INSTALL_SECRET_PROVIDERS.has(install.provider) && installControlProven(install)) {
    ids.push(provenPathDocIdFor(install.provider, (install.control_proof as ServiceInstallControlProof).project_path));
  }
  return ids;
}

/**
 * True when `installationId` can be part of a document id. Installation ids
 * arrive from request bodies, URL parameters and webhook payloads; one that is
 * not a plain token (a "/", a control character, an over-long value) names no
 * install and must never reach a document reference, which would throw.
 */
export function isUsableInstallationId(installationId: unknown): installationId is string {
  return typeof installationId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(installationId);
}

// -----------------------------------------------------------------------------
// CRUD
// -----------------------------------------------------------------------------

/**
 * Providers whose installs are registered self-serve with a Provian-minted
 * per-install webhook secret. GitHub is deliberately absent:
 * the GitHub App's app-level secret verifies its deliveries and is never
 * distributed, so its installs carry no secret.
 */
export const PER_INSTALL_SECRET_PROVIDERS: ReadonlySet<ServiceInstallProvider> =
  new Set(['gitlab', 'bitbucket']);

/** 32 bytes of entropy, hex — the minted per-install webhook secret. */
export function mintInstallWebhookSecret(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Thrown by `createServiceInstall` when the ACTIVE row it would write (for
 * gitlab/bitbucket with a proof: the proven path's row; otherwise the
 * (provider, installation_id) row) belongs to a different user. Callers map it to a 409 /
 * `conflict` answer; the row is never touched.
 */
export class ServiceInstallOwnedByOtherUserError extends Error {
  readonly code = 'install_owned_by_other_user' as const;
  constructor(readonly provider: ServiceInstallProvider, readonly installationId: string) {
    super(`service install ${provider}_${installationId} is owned by another user`);
    this.name = 'ServiceInstallOwnedByOtherUserError';
  }
}

export interface CreateServiceInstallResult {
  doc: ServiceInstallDocument;
  /**
   * True iff THIS call minted a fresh webhook secret (first registration, a
   * legacy secret-less row, or re-registration after revoke). The caller
   * returns the secret to the owner ONLY in that case — the once-only
   * disclosure rule (pitfall #26). False for github (never minted) and for
   * an idempotent re-POST on an active install that already has one.
   */
  secretIssued: boolean;
}

/**
 * Create the install pointer. Idempotent for re-installs of the same
 * (provider, installation_id): a re-install resets `installed_at` and
 * clears `revoked_at` so a user who uninstalls and reinstalls on the
 * service side re-enters an active state without manual reset.
 *
 * Per-install secret lifecycle, for gitlab/bitbucket only:
 * - fresh registration → mint;
 * - legacy secret-less active row → mint on re-registration (upgrade);
 * - re-registration AFTER revoke → mint a NEW secret (rotation: revoke +
 * re-register is the rotation path);
 * - re-POST on an active row that already has one → PRESERVE (no silent
 * rotation; the live forge webhook keeps working) and issue nothing.
 *
 * Throws if `installation_id` or `user_id` is empty - callers should
 * have validated upstream, but this is a cheap defensive check.
 */
export async function createServiceInstall(
  db: Firestore,
  params: {
    user_id: string;
    provider: ServiceInstallProvider;
    installation_id: string;
    /** gitlab/bitbucket: the control proof this registration just established. */
    control_proof?: ServiceInstallControlProof;
  },
): Promise<CreateServiceInstallResult> {
  if (!params.user_id) throw new Error('createServiceInstall: user_id is required');
  if (!params.installation_id) throw new Error('createServiceInstall: installation_id is required');
  if (!isUsableInstallationId(params.installation_id)) {
    throw new Error('createServiceInstall: installation_id is not a usable id');
  }

  const wantsSecret = PER_INSTALL_SECRET_PROVIDERS.has(params.provider);
  // A proven gitlab/bitbucket registration is keyed by the path it proved, so
  // the project id it names can never hold a project the registrant did not
  // prove: uniqueness, the hijack guard and secret reuse all apply per path.
  const provenPath = wantsSecret && params.control_proof !== undefined ? params.control_proof.project_path : null;
  if (provenPath !== null && (typeof provenPath !== 'string' || provenPath.length === 0 || provenPath !== provenPath.trim().toLowerCase())) {
    throw new Error('createServiceInstall: control_proof.project_path is not a normalized path');
  }
  const ref = db.collection(COLLECTION).doc(provenPath !== null
    ? provenPathDocIdFor(params.provider, provenPath)
    : docIdFor(params.provider, params.installation_id));
  // The same wallet's earlier row keyed by this id (registered before
  // registrations were keyed by proven path) is superseded by its proven one.
  const legacyRef = provenPath !== null
    ? db.collection(COLLECTION).doc(docIdFor(params.provider, params.installation_id))
    : null;
  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists ? (snap.data() as ServiceInstallDocument) : null;
    const legacySnap = legacyRef !== null ? await tx.get(legacyRef) : null;
    const legacy = legacySnap !== null && legacySnap.exists ? (legacySnap.data() as ServiceInstallDocument) : null;
    // HIJACK GUARD: an ACTIVE row belongs to exactly one user, and
    // re-pointing it is refused HERE, inside the transaction, for every provider.
    // The GitHub connect flow had no owner check at all — its setup-callback is
    // unauthenticated and takes `installation_id` from GitHub's redirect query
    // string, so any user could complete their own pending state with a victim's
    // installation id and, on poll, take over the victim's webhook deliveries
    // (and so the minting of the victim's commits). The GitLab/Bitbucket route
    // checks were read-then-set races. A REVOKED row may be re-registered by
    // anyone: revoke + re-register is the documented rotation / re-point path.
    //
    // One exception, for the self-serve providers only: an active row that
    // carries NO control proof does not hold the project against a registrant
    // who has just proved control of it. Such a row authenticates nothing (the
    // receiver refuses it), so it must not lock the real maintainer out. The
    // new owner always gets a fresh secret.
    const heldByOther = existing !== null && existing.revoked_at === null && existing.user_id !== params.user_id;
    const supersedesUnproven = heldByOther
      && wantsSecret
      && params.control_proof !== undefined
      && !installControlProven(existing);
    if (heldByOther && !supersedesUnproven) {
      throw new ServiceInstallOwnedByOtherUserError(params.provider, params.installation_id);
    }
    const keepExistingSecret = wantsSecret
      && existing !== null
      && existing.user_id === params.user_id
      && existing.installation_id === params.installation_id
      && existing.revoked_at === null
      && typeof existing.webhook_secret === 'string'
      && existing.webhook_secret.length > 0;
    const secretIssued = wantsSecret && !keepExistingSecret;
    // A read token is the owner's: it survives only the same wallet
    // re-registering an active install of the same project.
    const keepReadToken = keepExistingSecret;

    const doc: ServiceInstallDocument = {
      user_id: params.user_id,
      provider: params.provider,
      installation_id: params.installation_id,
      installed_at: Date.now(),
      revoked_at: null,
      ...(wantsSecret
        ? {
          webhook_secret: keepExistingSecret
            ? (existing!.webhook_secret as string)
            : mintInstallWebhookSecret(),
          // A registration without proof records none, and clears any earlier
          // one: the proof is of THIS registration, never inherited.
          control_proof: params.control_proof ?? null,
          ...(keepReadToken ? {} : { read_token_sealed: null, read_token_set_at: null }),
        }
        : {}),
    };
    // Merge, never replace: the stamped forge account (`forge_account_id` /
    // `forge_account_login`, the stable scope of every author mapping) survives
    // a same-owner re-install or a post-revoke re-point. Every field this call
    // owns is written explicitly above, so nothing stale can hide behind it.
    tx.set(ref, doc, { merge: true });
    // Revoke only this wallet's own earlier id-keyed row for the same provider
    // and id; another wallet's row is never touched. It authenticated nothing,
    // and left active it would stand beside the proven install wherever the
    // owner's installs are read by id.
    if (legacyRef !== null && legacy !== null
      && legacy.user_id === params.user_id
      && legacy.provider === params.provider
      && legacy.installation_id === params.installation_id
      && legacy.revoked_at == null) {
      tx.update(legacyRef, { revoked_at: doc.installed_at });
    }
    return { doc, secretIssued };
  });
}

/**
 * Resolve an install by (provider, installation_id): a github install, or a
 * gitlab/bitbucket row from before registrations were keyed by proven path
 * (such a row authenticates no delivery). A proven gitlab/bitbucket install is
 * found by `getProvenServiceInstallByProjectPath`, or among its owner's
 * installs by `getOwnedServiceInstallsByInstallationId`.
 *
 * Returns null when no install exists. Returns the document including
 * `revoked_at` when revoked - callers decide whether a revoked install
 * is still acceptable (the webhook verifier rejects it).
 */
export async function getServiceInstallByInstallationId(
  db: Firestore,
  provider: ServiceInstallProvider,
  installationId: string,
): Promise<ServiceInstallDocument | null> {
  if (!isUsableInstallationId(installationId)) return null;
  const snap = await db.collection(COLLECTION).doc(docIdFor(provider, installationId)).get();
  if (!snap.exists) return null;
  return snap.data() as ServiceInstallDocument;
}

/**
 * The proven gitlab/bitbucket install for a normalized project path, or null.
 * The webhook receivers resolve every delivery this way: by the path the forge
 * delivered, never by the project id alone.
 */
export async function getProvenServiceInstallByProjectPath(
  db: Firestore,
  provider: ServiceInstallProvider,
  projectPath: string,
): Promise<ServiceInstallDocument | null> {
  if (!PER_INSTALL_SECRET_PROVIDERS.has(provider) || projectPath.length === 0) return null;
  const snap = await db.collection(COLLECTION).doc(provenPathDocIdFor(provider, projectPath)).get();
  if (!snap.exists) return null;
  const install = snap.data() as ServiceInstallDocument;
  return install.provider === provider && installControlProven(install)
    && (install.control_proof as ServiceInstallControlProof).project_path === projectPath
    ? install
    : null;
}

/**
 * The caller's own installs for (provider, installation_id), wherever they are
 * keyed. Owner-scoped: another wallet's row with the same id is never seen.
 */
export async function getOwnedServiceInstallsByInstallationId(
  db: Firestore,
  userId: string,
  provider: ServiceInstallProvider,
  installationId: string,
): Promise<ServiceInstallDocument[]> {
  if (!userId || !isUsableInstallationId(installationId)) return [];
  return (await getServiceInstallsByUser(db, userId))
    .filter((install) => install.user_id === userId
      && install.provider === provider
      && install.installation_id === installationId);
}

/**
 * The caller's ACTIVE, PROVEN gitlab/bitbucket install for this id, or null.
 * Owner-scoped like every other owner read: another wallet's row is never seen.
 */
export async function getOwnedActiveProvenInstall(
  db: Firestore,
  userId: string,
  provider: ServiceInstallProvider,
  installationId: string,
): Promise<ServiceInstallDocument | null> {
  if (!PER_INSTALL_SECRET_PROVIDERS.has(provider)) return null;
  const owned = await getOwnedServiceInstallsByInstallationId(db, userId, provider, installationId);
  for (const install of owned) {
    if (install.revoked_at !== null || !installControlProven(install)) continue;
    const proven = await getProvenServiceInstallByProjectPath(
      db, provider, (install.control_proof as ServiceInstallControlProof).project_path,
    );
    if (proven !== null && proven.user_id === userId && proven.revoked_at === null
      && proven.installation_id === installationId) {
      return proven;
    }
  }
  return null;
}

/** The fields of a proven install its owner may change after registration. */
export interface ProvenInstallReadAccessPatch {
  read_token_sealed?: string | null;
  read_token_set_at?: number | null;
  repo_visibility?: 'public' | 'private' | 'unknown' | null;
}

/**
 * Update the read-access fields of a proven install, transactionally, only
 * while it is still active and still this wallet's for this id. Returns false
 * when it is not (revoked, re-pointed, or gone) and nothing was written.
 */
export async function updateProvenInstallReadAccess(
  db: Firestore,
  provider: ServiceInstallProvider,
  projectPath: string,
  expected: { userId: string; installationId: string },
  patch: ProvenInstallReadAccessPatch,
): Promise<boolean> {
  if (!PER_INSTALL_SECRET_PROVIDERS.has(provider) || projectPath.length === 0) return false;
  const ref = db.collection(COLLECTION).doc(provenPathDocIdFor(provider, projectPath));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const row = snap.data() as ServiceInstallDocument;
    if (row.provider !== provider || row.user_id !== expected.userId
      || row.installation_id !== expected.installationId || row.revoked_at !== null
      || !installControlProven(row)
      || (row.control_proof as ServiceInstallControlProof).project_path !== projectPath) {
      return false;
    }
    tx.update(ref, { ...patch });
    return true;
  });
}

/**
 * Revoke every ACTIVE install of the caller for (provider, installation_id),
 * wherever it is keyed. `found` says whether the caller owns any such install
 * (active or not); `revoked` counts the rows this call revoked.
 */
export async function revokeOwnedServiceInstalls(
  db: Firestore,
  userId: string,
  provider: ServiceInstallProvider,
  installationId: string,
): Promise<{ found: boolean; revoked: number }> {
  const owned = await getOwnedServiceInstallsByInstallationId(db, userId, provider, installationId);
  let revoked = 0;
  const seen = new Set<string>();
  for (const install of owned) {
    for (const docId of candidateDocIds(install)) {
      if (seen.has(docId)) continue;
      seen.add(docId);
      const ref = db.collection(COLLECTION).doc(docId);
      const snap = await ref.get();
      if (!snap.exists) continue;
      const row = snap.data() as ServiceInstallDocument;
      if (row.user_id !== userId || row.provider !== provider || row.installation_id !== installationId) continue;
      if (row.revoked_at != null) continue;
      // Revoking discards the read token with the install.
      await ref.update({ revoked_at: Date.now(), read_token_sealed: null, read_token_set_at: null });
      revoked += 1;
    }
  }
  return { found: owned.length > 0, revoked };
}

/**
 * Mark an install as revoked. Idempotent - calling on an already-revoked
 * install is a no-op (the original `revoked_at` is preserved).
 *
 * The user revokes on the service's own domain (e.g. github.com); the
 * relay learns about it via a webhook-side signal in a later step. This
 * function is the write path for that signal.
 *
 * Returns true if the install existed (whether or not the call changed
 * state), false if no such install was found.
 */
export async function markServiceInstallRevoked(
  db: Firestore,
  provider: ServiceInstallProvider,
  installationId: string,
): Promise<boolean> {
  if (!isUsableInstallationId(installationId)) return false;
  const ref = db.collection(COLLECTION).doc(docIdFor(provider, installationId));
  const snap = await ref.get();
  if (!snap.exists) return false;
  const data = snap.data() as ServiceInstallDocument;
  if (data.revoked_at != null) return true; // already revoked; idempotent no-op
  await ref.update({ revoked_at: Date.now() });
  return true;
}

/**
 * The stable forge-account scope an install serves — the id author mappings
 * are keyed to. ONE definition, shared by the webhook receivers, the
 * registration route, and the revocation authority check, so the scope rule
 * cannot drift between them (self-referential-control doctrine).
 *
 * - github: the stamped `forge_account_id` (from the first HMAC-verified
 * delivery's `repository.owner.id`). NULL until stamped — a never-pushed
 * github install cannot scope anything yet (Unknown = Block, never a
 * guess). installation_id is deliberately NOT a fallback here: GitHub
 * installation ids and account ids are different numbering spaces, and a
 * cross-space compare could collide.
 * - gitlab / bitbucket: the PROVEN project path (GitLab `group/project`,
 * Bitbucket `workspace/repo`). The project id a registrant names is not
 * proven, so two wallets may name the same id; scoping by it would let one
 * wallet's mappings attribute another's deliveries. The path is held by one
 * active registration at a time, and survives a wallet re-point. NULL for a
 * row with no proof, which authenticates nothing.
 */
export function installForgeAccountScope(install: ServiceInstallDocument): string | null {
  if (install.provider === 'github') {
    return typeof install.forge_account_id === 'string' && install.forge_account_id.length > 0
      ? install.forge_account_id
      : null;
  }
  return installControlProven(install) ? (install.control_proof as ServiceInstallControlProof).project_path : null;
}

/**
 * Stamp the forge account a github install serves, learned from an
 * HMAC-verified delivery's `repository.owner`. Idempotent: writes only when
 * the stored value is missing or changed, never creates a row, and MUST only
 * be called after the delivery's signature has verified (the stamp is what
 * authorizes explicit contributor-registration scoping, so it can only ever
 * derive from an authenticated payload). Returns true iff a write happened.
 */
export async function stampServiceInstallForgeAccount(
  db: Firestore,
  provider: ServiceInstallProvider,
  installationId: string,
  account: { id: string; login: string | null },
): Promise<boolean> {
  if (!account.id) return false;
  if (!isUsableInstallationId(installationId)) return false;
  const ref = db.collection(COLLECTION).doc(docIdFor(provider, installationId));
  const snap = await ref.get();
  if (!snap.exists) return false;
  const data = snap.data() as ServiceInstallDocument;
  if (data.forge_account_id === account.id && (data.forge_account_login ?? null) === account.login) {
    return false;
  }
  await ref.update({
    forge_account_id: account.id,
    forge_account_login: account.login,
  });
  return true;
}

/**
 * List all installs for a given user. Used by the future user-facing
 * "connected services" view and by revocation flows that need to clean
 * up all of a user's installs at once.
 */
export async function getServiceInstallsByUser(
  db: Firestore,
  userId: string,
): Promise<ServiceInstallDocument[]> {
  if (!userId) return [];
  const snaps = await db
    .collection(COLLECTION)
    .where('user_id', '==', userId)
    .get();
  return snaps.docs.map((d) => d.data() as ServiceInstallDocument);
}

/** The client list and the observer's active-install probe use separate bounded views. */
export async function readServiceInstallPage(
  db: Firestore, userId: string, opts: { cursor?: KeysetCursor; provider?: ServiceInstallProvider; activeOnly?: boolean } = {},
): Promise<{ installs: Array<ServiceInstallDocument & { install_row_id: string }>; next_cursor: string | null }> {
  if (opts.activeOnly && !opts.provider) throw new Error('active_install_view_requires_provider');
  const size = opts.activeOnly ? 1 : 50;
  const limit = opts.activeOnly ? size : size + 1;
  const ready = await privateOrderReady(db, COLLECTION);
  if (isPrivateFirestore(db) && !ready) throw new Error('install_order_index_unavailable');
  let rows: { id: string; data: ServiceInstallDocument }[];
  if (ready) {
    const view = opts.activeOnly ? 'install_owner_provider_active' : opts.provider ? 'install_owner_provider' : 'install_owner';
    const partition = opts.provider ? [userId, opts.provider] : [userId];
    rows = await readPrivateOrderPage(db, COLLECTION, view, partition,
      { limit, direction: 'asc', cursor: opts.cursor }, (data, id) => ({ id, data: data as ServiceInstallDocument }));
  } else {
    let query = db.collection(COLLECTION).where('user_id', '==', userId);
    if (opts.provider) query = query.where('provider', '==', opts.provider);
    query = query.orderBy(FieldPath.documentId());
    if (opts.cursor) query = query.startAfter(opts.cursor.documentId);
    // The raw test and local-store path has no private active predicate for rows predating revoked_at.
    const result = await (opts.activeOnly ? query : query.limit(limit)).get();
    rows = result.docs.map(doc => ({ id: doc.id, data: doc.data() as ServiceInstallDocument }));
    if (opts.activeOnly) rows = rows.filter(row => row.data.revoked_at == null).slice(0, size);
  }
  const page = rows.slice(0, size);
  return {
    installs: page.map(row => ({ ...row.data,
      install_row_id: crypto.createHash('sha256').update(JSON.stringify([userId, row.id])).digest('base64url'),
    })),
    next_cursor: rows.length > size ? encodeKeysetCursor(0, page[page.length - 1].id) : null,
  };
}
