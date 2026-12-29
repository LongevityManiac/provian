import crypto from 'crypto';
import { FieldPath, type Firestore } from 'firebase-admin/firestore';
import { encodeKeysetCursor, type KeysetCursor } from '../pagination/keyset-cursor';
import { privateOrderReady, readPrivateOrderPage } from '../provenance/private-order-query';
import { isPrivateFirestore, privateStorageId, rawPrivateFirestore } from '../provenance/private-store';
import { AUTHOR_MAPPINGS_COLLECTION as COLLECTION, AUTHOR_MAPPING_COUNTS_COLLECTION } from '../provenance/private-author-mapping-counts';
import { type ServiceInstallProvider } from '../witnesses/service-installs';

export type AuthorKeyType = 'email' | 'username' | 'account_id' | 'signature_key';
export type AuthorMappingStatus = 'active' | 'revoked';
// `agent_wallet_signature` — the contributor's agent proved consent by signing a
//   PoP challenge (routes/agent-attribution.ts). Used for anyone crediting an
//   identity to an AGENT wallet.
// `repo_owner_capture` — the repo OWNER's own identity, auto-bound from a signed
//   webhook payload with no PoP signature. The proof is external: the
//   wallet-authenticated connect bound the installation to the owner's wallet, and
//   the HMAC-signed install payload asserts the owner's GitHub account. This exists
//   only so the owner's OWN commits stay attributable after the install-owner
//   fallback was removed (the owner never signs a challenge for their own identity).
// `forge_identity_proof` — the install owner's OWN forge account, read from the
//   forge with the owner's own credential (an identity link, see
//   witnesses/forge-identity.ts and witnesses/github-identity-link.ts). Resolved
//   live from the link, never stored as a mapping row.
export type AuthorMappingVerifiedBy = 'agent_wallet_signature' | 'repo_owner_capture' | 'forge_identity_proof';

export interface AuthorKeyCandidate {
  type: AuthorKeyType;
  value: string;
}

export interface NormalizedAuthorKey {
  type: AuthorKeyType;
  value: string;
  hash: string;
}

export interface AgentAuthorMappingDocument {
  mapping_id: string;
  provider: ServiceInstallProvider;
  /**
   * 2026-08-16 re-key: the STABLE scope of the mapping — the forge account
   * (GitHub account databaseId / GitLab project id / Bitbucket repo uuid) the
   * identity is registered under. The mapping doc id digests THIS, never a
   * wallet id, so a GitHub-side reinstall (new installation_id) or a wallet
   * re-point can never orphan a mapping (the 08-13 production orphan
   * mechanism). `source_owner_wallet_id` remains as vouching PROVENANCE only
   * — who authorized the registration — and no resolution path conditions
   * on it.
   */
  forge_account_id: string;
  /** Display-only login for the forge account; null when unknown. */
  forge_account_login: string | null;
  source_owner_wallet_id: string;
  agent_wallet_id: string;
  agent_id: string;
  agent_address: string;
  author_key_type: AuthorKeyType;
  author_key: string;
  author_key_hash: string;
  key_fingerprint: string | null;
  verified_by: AuthorMappingVerifiedBy;
  status: AuthorMappingStatus;
  created_at: number;
  verified_at: number;
  revoked_at: number | null;
}

export interface ResolvedAuthorAttribution {
  mode: 'verified_author_mapping';
  mappingId: string;
  provider: ServiceInstallProvider;
  /** The stable forge-account scope the match was found under. */
  forgeAccountId: string;
  /** Pass-through of the CURRENT install owner (metadata provenance only). */
  sourceOwnerWalletId: string;
  agentWalletId: string;
  agentId: string;
  agentAddress: string;
  authorKeyType: AuthorKeyType;
  authorKeyHash: string;
  verifiedBy: AuthorMappingVerifiedBy;
}

export interface AttributionMetadata {
  mode: 'installation_owner' | 'verified_author_mapping';
  provider: ServiceInstallProvider;
  source_owner_wallet_id: string;
  forge_account_id?: string;
  agent_wallet_id?: string;
  agent_id?: string;
  mapping_id?: string;
  author_key_type?: AuthorKeyType;
  author_key_hash?: string;
  verified_by?: AuthorMappingVerifiedBy;
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const SUPPORTED_PROVIDERS: ServiceInstallProvider[] = ['github', 'gitlab', 'bitbucket'];
const SUPPORTED_KEY_TYPES: AuthorKeyType[] = ['email', 'username', 'account_id', 'signature_key'];

export function isServiceInstallProvider(value: unknown): value is ServiceInstallProvider {
  return typeof value === 'string' && SUPPORTED_PROVIDERS.includes(value as ServiceInstallProvider);
}

export function isAuthorKeyType(value: unknown): value is AuthorKeyType {
  return typeof value === 'string' && SUPPORTED_KEY_TYPES.includes(value as AuthorKeyType);
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function extractEmail(value: string): string | null {
  const direct = normalizeAuthorKey({ type: 'email', value });
  if (direct) return direct.value;

  const match = value.match(/<([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)>/);
  if (!match) return null;
  return normalizeAuthorKey({ type: 'email', value: match[1] })?.value ?? null;
}

function pushCandidate(candidates: AuthorKeyCandidate[], type: AuthorKeyType, value: unknown): void {
  if (typeof value === 'number' && Number.isFinite(value)) {
    candidates.push({ type, value: String(value) });
    return;
  }
  if (typeof value !== 'string' || value.trim().length === 0) return;
  candidates.push({ type, value });
}

function dedupeCandidates(candidates: AuthorKeyCandidate[]): AuthorKeyCandidate[] {
  const seen = new Set<string>();
  const result: AuthorKeyCandidate[] = [];
  for (const candidate of candidates) {
    const normalized = normalizeAuthorKey(candidate);
    if (!normalized) continue;
    const key = `${normalized.type}:${normalized.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ type: normalized.type, value: normalized.value });
  }
  return result;
}

export function normalizeAuthorKey(candidate: AuthorKeyCandidate): NormalizedAuthorKey | null {
  if (!isAuthorKeyType(candidate.type) || typeof candidate.value !== 'string') return null;
  let value = candidate.value.trim();
  if (!value) return null;

  if (candidate.type === 'email') {
    value = value.toLowerCase();
    if (!EMAIL_RE.test(value)) return null;
  } else if (candidate.type === 'username') {
    value = value.replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_.-]{1,200}$/.test(value)) return null;
  } else if (candidate.type === 'account_id') {
    value = value.toLowerCase();
    if (value.length > 240) return null;
  } else if (candidate.type === 'signature_key') {
    value = value.toLowerCase().replace(/^0x/, '');
    if (!/^[0-9a-f]{40,200}$/.test(value)) return null;
  }

  return {
    type: candidate.type,
    value,
    hash: sha256(`${candidate.type}:${value}`),
  };
}

export function mappingClaims(params: {
  provider: ServiceInstallProvider;
  forgeAccountId: string;
  sourceOwnerWalletId: string;
  agentWalletId: string;
  authorKey: NormalizedAuthorKey;
}): Record<string, string> {
  return {
    provider: params.provider,
    // The agent's PoP signature commits to the STABLE scope the identity is
    // registered under, so a challenge issued for one forge account can never
    // be replayed to bind the identity on another.
    forge_account_id: params.forgeAccountId,
    source_owner_wallet_id: params.sourceOwnerWalletId,
    agent_wallet_id: params.agentWalletId,
    author_key_type: params.authorKey.type,
    author_key_hash: params.authorKey.hash,
  };
}

/**
 * Deterministic mapping doc id. Digests the STABLE forge-account scope —
 * never a wallet id — so re-installs and wallet re-points land on the same
 * doc (the 2026-08-16 re-key; the prior wallet-keyed digest is what orphaned
 * every mapping on the 08-13 re-install). Exported so tests and consumers
 * bind to this single derivation instead of re-declaring it.
 */
export function mappingDocId(params: {
  provider: ServiceInstallProvider;
  forgeAccountId: string;
  authorKey: NormalizedAuthorKey;
}): string {
  const digest = sha256([
    params.provider,
    params.forgeAccountId,
    params.authorKey.type,
    params.authorKey.value,
  ].join('|')).slice(0, 40);
  return `${params.provider}_${digest}`;
}

export async function createVerifiedAuthorMapping(
  db: Firestore,
  params: {
    provider: ServiceInstallProvider;
    forgeAccountId: string;
    forgeAccountLogin?: string | null;
    sourceOwnerWalletId: string;
    agentWalletId: string;
    agentId: string;
    agentAddress: string;
    authorKey: NormalizedAuthorKey;
    keyFingerprint?: string | null;
  },
): Promise<AgentAuthorMappingDocument> {
  const mappingId = mappingDocId({
    provider: params.provider,
    forgeAccountId: params.forgeAccountId,
    authorKey: params.authorKey,
  });
  const ref = db.collection(COLLECTION).doc(mappingId);
  const now = Date.now();

  return await db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const existing = snap.data() as Partial<AgentAuthorMappingDocument>;
      // One active wallet per identity per forge account — preserved verbatim
      // at the re-keyed granularity.
      if (
        existing.status === 'active' &&
        existing.agent_wallet_id &&
        existing.agent_wallet_id !== params.agentWalletId
      ) {
        throw new Error('author_key_already_mapped');
      }
    }

    const doc: AgentAuthorMappingDocument = {
      mapping_id: mappingId,
      provider: params.provider,
      forge_account_id: params.forgeAccountId,
      forge_account_login: params.forgeAccountLogin ?? null,
      source_owner_wallet_id: params.sourceOwnerWalletId,
      agent_wallet_id: params.agentWalletId,
      agent_id: params.agentId,
      agent_address: params.agentAddress,
      author_key_type: params.authorKey.type,
      author_key: params.authorKey.value,
      author_key_hash: params.authorKey.hash,
      key_fingerprint: params.keyFingerprint ?? null,
      verified_by: 'agent_wallet_signature',
      status: 'active',
      created_at: snap.exists
        ? (snap.data() as Partial<AgentAuthorMappingDocument>).created_at ?? now
        : now,
      verified_at: now,
      revoked_at: null,
    };
    tx.set(ref, doc);
    return doc;
  });
}

/**
 * Resolve the human owner's CANONICAL accrual identity from the `wallets` DOC id
 * the forge witness seals as the actor (`service_installs.user_id` is a wallets
 * doc id, not a user_id).
 *
 * An owner-capture mapping must store the wallet's `user_id` FIELD — the key
 * `pvt_accrual` / `wallets.pe_count` / the leaderboard read — and its on-chain
 * `address`, NOT the wallets doc id. A doc id keyed into `resolveWalletRef`
 * (accrual) matches nothing, so a doc-id-keyed PE landed in a phantom
 * `pvt_accrual/<walletDocId>` and never incremented pe_count, and `agent_address`
 * stayed empty. Id-bound + human-typed, mirroring the / doc-id fallback
 * discipline. Returns null (fail-closed, Unknown = Block) when the wallet cannot
 * be resolved — the caller then declines to create a mis-keyed mapping and the
 * commit drops unmapped, exactly as an unresolved author does today.
 */
async function resolveOwnerWalletIdentity(
  db: Firestore,
  ownerWalletId: string,
): Promise<{ userId: string; address: string } | null> {
  // Handle whichever id-space `service_installs.user_id` is in (the class-fix
  // discipline of resolveMintRecipientAddress: query the spaces, don't assume).
  // (1) Already a canonical user_id — the `user_id` FIELD names it; keep it as the
  // accrual key and only resolve the address.
  const byUser = await db.collection('wallets').where('user_id', '==', ownerWalletId).get();
  const byUserDocs = byUser.docs ?? [];
  if (byUserDocs.length > 0) {
    const data = (byUserDocs[0].data() ?? {}) as Record<string, unknown>;
    const address = typeof data.address === 'string' ? data.address : '';
    return { userId: ownerWalletId, address };
  }
  // (2) The forge-witness shape — a wallets DOC id. Resolve by doc id, id-bound +
  // human-typed, and CONVERT to the wallet's user_id field (the accrual key).
  if (ownerWalletId.startsWith('wallet_')) {
    const snap = await db.collection('wallets').doc(ownerWalletId).get();
    if (snap.exists) {
      const data = (snap.data() ?? {}) as Record<string, unknown>;
      const userId = typeof data.user_id === 'string' ? data.user_id : '';
      if (data.id === ownerWalletId && data.type === 'human' && userId) {
        const address = typeof data.address === 'string' ? data.address : '';
        return { userId, address };
      }
    }
  }
  return null;
}

/**
 * Auto-create a repo-OWNER author mapping (verified_by 'repo_owner_capture') with
 * NO PoP signature. Called from the GitHub webhook when a User-account install's
 * push arrives and the owner's own identity is not yet mapped, so the owner's own
 * commits remain attributable after the install-owner fallback was removed.
 *
 * The mapping's `agent_wallet_id` stays the wallets DOC id (the scope/rebind key),
 * but `agent_id` (the accrual key) and `agent_address` are resolved to the
 * wallet's `user_id` field and on-chain address via `resolveOwnerWalletIdentity`
 * Returns null when that resolution fails — fail-closed, so a mis-keyed
 * mapping is never created.
 *
 * Precedence rules (2026-08-16 re-key):
 *  - An existing `agent_wallet_signature` mapping is ALWAYS returned untouched —
 *    explicit registration (including its revocation) outranks auto-capture.
 *  - An existing `repo_owner_capture` mapping pointing at the CURRENT install
 *    owner is returned untouched — EXCEPT when its stored `agent_id`/`agent_address`
 *    are stale (a legacy doc-id-keyed mapping), which is HEALED in place to the
 *    resolved user_id/address (self-heal; a same-owner revocation still stays
 *    respected — status is not touched by the heal).
 *  - An existing `repo_owner_capture` mapping pointing at a DIFFERENT wallet is
 *    REBOUND to the current install owner: owner-capture mappings are
 *    derivative of install ownership and follow it (conductor decision 4 —
 *    this is what makes a re-install self-healing for the owner's own
 *    identity with zero setup). The rebind re-activates: a revocation made
 *    under the PREVIOUS ownership era does not bind the new owner, whose
 *    authenticated connect + this HMAC-signed delivery are fresh consent.
 */
export async function createOwnerCaptureMapping(
  db: Firestore,
  params: {
    provider: ServiceInstallProvider;
    forgeAccountId: string;
    forgeAccountLogin?: string | null;
    ownerWalletId: string;
    authorKey: NormalizedAuthorKey;
  },
): Promise<AgentAuthorMappingDocument | null> {
  // Resolve the owner's canonical accrual identity BEFORE the transaction — the
  // wallet's user_id/address are stable, so this needs no txn isolation. A failure
  // here fails the whole capture closed (Unknown = Block); no mis-keyed mapping is
  // ever written.
  const identity = await resolveOwnerWalletIdentity(db, params.ownerWalletId);
  if (!identity) return null;

  const mappingId = mappingDocId({
    provider: params.provider,
    forgeAccountId: params.forgeAccountId,
    authorKey: params.authorKey,
  });
  const ref = db.collection(COLLECTION).doc(mappingId);
  const now = Date.now();

  return await db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const existing = snap.data() as AgentAuthorMappingDocument;
      if (existing.verified_by === 'agent_wallet_signature') {
        // Never clobber an explicit signed mapping; auto-capture is additive.
        return existing;
      }
      if (existing.agent_wallet_id === params.ownerWalletId) {
        // Idempotent re-capture under the same owner — but HEAL a legacy mapping
        // whose agent_id/agent_address were the wallets doc id / empty. Only
        // the two accrual-identity fields move; status/revocation is untouched so a
        // same-owner revocation stays respected.
        if (existing.agent_id === identity.userId
          && existing.agent_address === identity.address) {
          return existing;
        }
        const healed: AgentAuthorMappingDocument = {
          ...existing,
          agent_id: identity.userId,
          agent_address: identity.address,
        };
        tx.set(ref, healed);
        return healed;
      }
      // Owner-capture follows the CURRENT install owner (rebind).
      const rebound: AgentAuthorMappingDocument = {
        ...existing,
        forge_account_id: params.forgeAccountId,
        forge_account_login: params.forgeAccountLogin ?? existing.forge_account_login ?? null,
        source_owner_wallet_id: params.ownerWalletId,
        agent_wallet_id: params.ownerWalletId,
        agent_id: identity.userId,
        agent_address: identity.address,
        verified_by: 'repo_owner_capture',
        status: 'active',
        verified_at: now,
        revoked_at: null,
      };
      tx.set(ref, rebound);
      return rebound;
    }
    const doc: AgentAuthorMappingDocument = {
      mapping_id: mappingId,
      provider: params.provider,
      forge_account_id: params.forgeAccountId,
      forge_account_login: params.forgeAccountLogin ?? null,
      source_owner_wallet_id: params.ownerWalletId,
      // The owner IS the credited party. agent_wallet_id stays the wallets DOC id
      // (the scope/rebind key), but agent_id is the wallet's user_id FIELD (the
      // accrual key) and agent_address its on-chain address.
      agent_wallet_id: params.ownerWalletId,
      agent_id: identity.userId,
      agent_address: identity.address,
      author_key_type: params.authorKey.type,
      author_key: params.authorKey.value,
      author_key_hash: params.authorKey.hash,
      key_fingerprint: null,
      verified_by: 'repo_owner_capture',
      status: 'active',
      created_at: now,
      verified_at: now,
      revoked_at: null,
    };
    tx.set(ref, doc);
    return doc;
  });
}

/**
 * Revoke a mapping. Sole authorized caller: the original vouching wallet
 * (`source_owner_wallet_id`).
 *
 * There is no authority extension letting "the CURRENT owner of an ACTIVE install
 * on the mapping's forge account" revoke too. With one, a re-install that
 * re-points install ownership to a new wallet handed that new wallet the power
 * to revoke every existing mapping on the forge account, including explicit
 * PoP-signed `agent_wallet_signature` mappings it never vouched. That is
 * orphaning by authority, and "a re-install can never orphan existing author
 * mappings" binds the revocation surface exactly as it binds resolution.
 * The consequence the extension tried to avoid is accepted deliberately: a
 * mapping vouched by a dead/replaced wallet stays active and irrevocable by
 * anyone else — a standing attribution, not a dangling capability. Owner-
 * capture mappings still follow install ownership through the REBIND path in
 * `createOwnerCaptureMapping`, which re-points rather than removes.
 */
export async function revokeAuthorMapping(
  db: Firestore,
  params: {
    mappingId: string;
    callerWalletId: string;
    /**
     * Part 2: an AGENT caller may also revoke a mapping that NAMES it as
     * the credited wallet — withdrawing its own signed consent. This only ever
     * reduces the caller's own attribution (its commits stop mapping to it and
     * drop unmapped); it can never move credit to anyone else, so it is not the
     * authority rejected. A human caller never gets this leg: human
     * wallets are credited only through owner-capture, which follows install
     * ownership (the rebind path), not this revocation surface.
     */
    callerIsAgent?: boolean;
  },
): Promise<boolean> {
  const ref = db.collection(COLLECTION).doc(params.mappingId);
  const snap = await ref.get();
  if (!snap.exists) return false;
  const data = snap.data() as Partial<AgentAuthorMappingDocument>;

  const isVouchingWallet = data.source_owner_wallet_id === params.callerWalletId;
  const isNamedAgent = params.callerIsAgent === true
    && data.verified_by === 'agent_wallet_signature'
    && data.agent_wallet_id === params.callerWalletId;
  if (!isVouchingWallet && !isNamedAgent) {
    throw new Error('not_mapping_owner');
  }

  if (data.status === 'revoked') return true;
  await ref.update({ status: 'revoked', revoked_at: Date.now() });
  return true;
}

const MAPPING_PAGE_SIZE = 50;

/** An owner sees its vouches. An agent also sees mappings naming its wallet. */
export async function readAuthorMappingPage(
  db: Firestore,
  walletId: string,
  isAgent: boolean,
  cursor?: KeysetCursor,
): Promise<{ mappings: AgentAuthorMappingDocument[]; next_cursor: string | null }> {
  const indexed = await privateOrderReady(db, COLLECTION);
  if (isPrivateFirestore(db) && !indexed) throw new Error('mapping_order_index_unavailable');
  const views = [['source_owner_wallet_id', 'mapping_source']] as [string, string][];
  if (isAgent) views.push(['agent_wallet_id', 'mapping_agent']);
  const pages = await Promise.all(views.map(async ([field, view]) => {
    if (indexed) return readPrivateOrderPage(db, COLLECTION, view, [walletId], { limit: MAPPING_PAGE_SIZE + 1, cursor },
      (data, id) => ({ id, data: data as AgentAuthorMappingDocument }));
    let query = db.collection(COLLECTION).where(field, '==', walletId).orderBy(FieldPath.documentId(), 'desc');
    if (cursor) query = query.startAfter(cursor.documentId);
    return (await query.limit(MAPPING_PAGE_SIZE + 1).get()).docs.map(doc => ({ id: doc.id, data: doc.data() as AgentAuthorMappingDocument }));
  }));
  const key = (id: string) => indexed ? privateStorageId(COLLECTION, id) : id;
  const unique = [...new Map(pages.flat().map(row => [row.id, row])).values()]
    .map(row => ({ ...row, key: key(row.id) }))
    .sort((a, b) => a.key === b.key ? 0 : a.key > b.key ? -1 : 1);
  const page = unique.slice(0, MAPPING_PAGE_SIZE);
  const next_cursor = unique.length > MAPPING_PAGE_SIZE ? encodeKeysetCursor(0, page[page.length - 1].id) : null;
  return { mappings: page.map(row => row.data), next_cursor };
}

export async function countActiveAuthorMappingsForAgent(
  db: Firestore,
  agentWalletId: string | null,
): Promise<number> {
  if (!agentWalletId) return 0;
  if (await privateOrderReady(db, COLLECTION)) {
    const ref = rawPrivateFirestore(db).collection(AUTHOR_MAPPING_COUNTS_COLLECTION)
      .doc(privateStorageId(AUTHOR_MAPPING_COUNTS_COLLECTION, agentWalletId));
    const count = (await ref.get()).get('active') ?? 0;
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid active author mapping count');
    return count;
  }
  const snap = await db.collection(COLLECTION)
    .where('agent_wallet_id', '==', agentWalletId)
    .where('status', '==', 'active')
    .get();
  return typeof snap.size === 'number' ? snap.size : snap.docs.length;
}

// -----------------------------------------------------------------------------
// Identity proof: a git identity maps only to a wallet that proved it
// -----------------------------------------------------------------------------

/**
 * GitLab and Bitbucket identity links: a forge account the wallet proved by
 * handing the relay its own credential once (witnesses/forge-identity.ts). The
 * forge itself answered who the credential belongs to and which email addresses
 * it has confirmed; the credential is never kept.
 */
export const FORGE_IDENTITY_LINKS_COLLECTION = 'forge_identity_links_v1';

/**
 * GitHub identity links: the GitHub account a wallet proved through GitHub's own
 * sign-in (witnesses/github-identity-link.ts writes them; this is their one name).
 */
export const GITHUB_WALLET_LINKS_COLLECTION = 'github_wallet_links_v1';
const GITHUB_WALLET_LINKS = GITHUB_WALLET_LINKS_COLLECTION;

/**
 * The hash a proven email is kept as: the same digest a commit author's email
 * normalizes to, so the address itself is never stored with the proof.
 */
export function provenEmailHash(email: string): string | null {
  return normalizeAuthorKey({ type: 'email', value: email })?.hash ?? null;
}

function linkEmailHashes(link: Record<string, unknown>): string[] {
  const hashes = link.verified_email_hashes;
  return Array.isArray(hashes) ? hashes.filter((h): h is string => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h)) : [];
}

const GITHUB_IDENTITY_REVOCATIONS = 'github_identity_revocations_v1';

/** One proven forge account: the author keys it proves, and the account it is. */
interface ProvenAccount {
  readonly accountId: string;
  readonly keyHashes: ReadonlySet<string>;
}

function hashesOf(keys: readonly AuthorKeyCandidate[]): Set<string> {
  const out = new Set<string>();
  for (const key of keys) {
    const normalized = normalizeAuthorKey(key);
    if (normalized) out.add(normalized.hash);
  }
  return out;
}

/**
 * The author-key hashes a GitHub identity link proves: the account id and the
 * emails GitHub verified. Only identifiers the forge never reassigns are proof
 * keys; a login can be renamed and taken by someone else, so it proves nothing.
 */
function gitHubLinkKeys(link: Record<string, unknown>): Set<string> {
  const keys: AuthorKeyCandidate[] = [];
  if (typeof link.github_id === 'string') keys.push({ type: 'account_id', value: link.github_id });
  const hashes = hashesOf(keys);
  for (const hash of linkEmailHashes(link)) hashes.add(hash);
  return hashes;
}

/**
 * The author-key hashes a GitLab/Bitbucket identity link proves: the account's
 * permanent ids (GitLab's numeric id; Bitbucket's account id and UUID) and its
 * confirmed emails. A GitLab username or Bitbucket nickname is chosen by its
 * owner, can be changed, and can then be taken by someone else: never a proof key.
 */
function forgeLinkKeys(link: Record<string, unknown>): Set<string> {
  const keys: AuthorKeyCandidate[] = [];
  if (typeof link.account_id === 'string') keys.push({ type: 'account_id', value: link.account_id });
  if (typeof link.uuid === 'string') keys.push({ type: 'account_id', value: link.uuid });
  const hashes = hashesOf(keys);
  for (const hash of linkEmailHashes(link)) hashes.add(hash);
  return hashes;
}

async function liveGitHubLink(db: Firestore, link: Record<string, unknown>): Promise<boolean> {
  if (link.verified_by !== 'github_user_oauth' || link.revoked_at !== null || typeof link.github_id !== 'string') return false;
  const revoked = (await db.collection(GITHUB_IDENTITY_REVOCATIONS).doc(link.github_id).get()).data() as
    Record<string, unknown> | undefined;
  return Number(link.verified_at) > Number(revoked?.revoked_at ?? 0);
}

function liveForgeLink(provider: ServiceInstallProvider, link: Record<string, unknown>): boolean {
  return link.provider === provider && link.verified_by === 'forge_user_token'
    && link.revoked_at === null && typeof link.account_id === 'string' && link.account_id.length > 0;
}

/** The forge accounts `walletId` has proven on `provider`, each with the author keys it proves. */
async function provenAccountsOf(
  db: Firestore,
  provider: ServiceInstallProvider,
  walletId: string,
  provenByMs?: number,
): Promise<ProvenAccount[]> {
  if (!walletId) return [];
  const accounts: ProvenAccount[] = [];
  if (provider === 'github') {
    const snap = await db.collection(GITHUB_WALLET_LINKS).where('wallet_id', '==', walletId).get();
    for (const doc of snap.docs) {
      const link = (doc.data() ?? {}) as Record<string, unknown>;
      if (link.wallet_id !== walletId || !await liveGitHubLink(db, link)) continue;
      if (provenByMs !== undefined && (typeof link.verified_at !== 'number'
        || !Number.isSafeInteger(link.verified_at) || link.verified_at > provenByMs)) continue;
      accounts.push({ accountId: link.github_id as string, keyHashes: gitHubLinkKeys(link) });
    }
    return accounts;
  }
  const snap = await db.collection(FORGE_IDENTITY_LINKS_COLLECTION).where('wallet_id', '==', walletId).get();
  for (const doc of snap.docs) {
    const link = (doc.data() ?? {}) as Record<string, unknown>;
    if (link.wallet_id !== walletId || !liveForgeLink(provider, link)) continue;
    accounts.push({ accountId: link.account_id as string, keyHashes: forgeLinkKeys(link) });
  }
  return accounts;
}

/** Whether exactly one live wallet holds this forge account (an account proven by two wallets proves neither). */
async function accountHeldByOneWallet(
  db: Firestore,
  provider: ServiceInstallProvider,
  accountId: string,
  walletId: string,
): Promise<boolean> {
  const holders = new Set<string>();
  if (provider === 'github') {
    const snap = await db.collection(GITHUB_WALLET_LINKS).where('github_id', '==', accountId).get();
    for (const doc of snap.docs) {
      const link = (doc.data() ?? {}) as Record<string, unknown>;
      if (typeof link.wallet_id === 'string' && await liveGitHubLink(db, link)) holders.add(link.wallet_id);
    }
  } else {
    const snap = await db.collection(FORGE_IDENTITY_LINKS_COLLECTION).where('account_id', '==', accountId).get();
    for (const doc of snap.docs) {
      const link = (doc.data() ?? {}) as Record<string, unknown>;
      if (typeof link.wallet_id === 'string' && liveForgeLink(provider, link)) holders.add(link.wallet_id);
    }
  }
  return holders.size === 1 && holders.has(walletId);
}

/**
 * The proven account of `walletId` that proves `authorKey`, or null. A git
 * identity (an email, a login, an account id) maps only to a wallet that proved
 * it: the forge itself said, to that wallet's own credential, that the account
 * is theirs and the email is one it confirmed. A key no live link proves — and
 * every `signature_key` and every `username` (owner-chosen, renameable, re-takeable)
 * — proves nothing.
 */
export async function provenAccountForKey(
  db: Firestore,
  provider: ServiceInstallProvider,
  walletId: string,
  authorKey: NormalizedAuthorKey,
  provenByMs?: number,
): Promise<string | null> {
  if (authorKey.type === 'signature_key' || authorKey.type === 'username') return null;
  for (const account of await provenAccountsOf(db, provider, walletId, provenByMs)) {
    if (!account.keyHashes.has(authorKey.hash)) continue;
    if (await accountHeldByOneWallet(db, provider, account.accountId, walletId)) return account.accountId;
  }
  return null;
}

export async function identityProvenByWallet(
  db: Firestore,
  provider: ServiceInstallProvider,
  walletId: string,
  authorKey: NormalizedAuthorKey,
): Promise<boolean> {
  return (await provenAccountForKey(db, provider, walletId, authorKey)) !== null;
}

/**
 * The install OWNER's own commit, attributed through the owner's proven forge
 * account: the person who registered the repository earns for the commits the
 * forge records as theirs, on GitHub, GitLab and Bitbucket alike. Only the
 * owner's own proven keys match; anyone else's commit stays unmapped.
 */
export async function resolveOwnerIdentityAttribution(
  db: Firestore,
  params: {
    provider: ServiceInstallProvider;
    forgeAccountId: string;
    ownerWalletId: string;
    candidates: AuthorKeyCandidate[];
    provenByMs?: number;
  },
): Promise<ResolvedAuthorAttribution | null> {
  const keys = dedupeCandidates(params.candidates)
    .map(normalizeAuthorKey)
    .filter((key): key is NormalizedAuthorKey => key !== null);
  for (const authorKey of keys) {
    const accountId = await provenAccountForKey(db, params.provider, params.ownerWalletId, authorKey, params.provenByMs);
    if (accountId === null) continue;
    const identity = await resolveOwnerWalletIdentity(db, params.ownerWalletId);
    if (!identity) return null;
    return {
      mode: 'verified_author_mapping',
      mappingId: `identity_${params.provider}_${sha256(`${params.provider}|${accountId}|${params.ownerWalletId}`).slice(0, 40)}`,
      provider: params.provider,
      forgeAccountId: params.forgeAccountId,
      sourceOwnerWalletId: params.ownerWalletId,
      agentWalletId: params.ownerWalletId,
      agentId: identity.userId,
      agentAddress: identity.address,
      authorKeyType: authorKey.type,
      authorKeyHash: authorKey.hash,
      verifiedBy: 'forge_identity_proof',
    };
  }
  return null;
}

/**
 * A delivery's attribution: a proven mapping under the forge-account scope, else
 * the install owner's own proven identity. The one resolver intake and provider
 * confirmation both use, so they always name the same actor.
 */
export async function resolveForgeAttribution(
  db: Firestore,
  params: {
    provider: ServiceInstallProvider;
    forgeAccountId: string;
    sourceOwnerWalletId: string;
    candidates: AuthorKeyCandidate[];
  },
): Promise<ResolvedAuthorAttribution | null> {
  return await resolveAgentAuthorAttribution(db, params)
    ?? await resolveOwnerIdentityAttribution(db, {
      provider: params.provider,
      forgeAccountId: params.forgeAccountId,
      ownerWalletId: params.sourceOwnerWalletId,
      candidates: params.candidates,
    });
}

/**
 * Resolve a delivery's author candidates to a verified mapping under the
 * STABLE forge-account scope (2026-08-16 re-key). Deliberately NO owner-wallet
 * condition: attribution matches whatever wallet the mapping names, however
 * many times the install has been reinstalled or re-pointed since the mapping
 * was vouched — that is exactly what "a re-install never orphans existing
 * author mappings" means. `sourceOwnerWalletId` is a pass-through recorded in
 * the PE's attribution metadata (who owns the delivering install today).
 * Direct doc gets per candidate replace the prior per-candidate full
 * owner-collection rescan.
 */
export async function resolveAgentAuthorAttribution(
  db: Firestore,
  params: {
    provider: ServiceInstallProvider;
    forgeAccountId: string;
    sourceOwnerWalletId: string;
    candidates: AuthorKeyCandidate[];
    provenByMs?: number;
  },
): Promise<ResolvedAuthorAttribution | null> {
  const normalized = dedupeCandidates(params.candidates)
    .map(normalizeAuthorKey)
    .filter((key): key is NormalizedAuthorKey => key !== null);

  for (const authorKey of normalized) {
    const docId = mappingDocId({
      provider: params.provider,
      forgeAccountId: params.forgeAccountId,
      authorKey,
    });
    const doc = await db.collection(COLLECTION).doc(docId).get();
    if (!doc.exists) continue;
    const data = doc.data() as Partial<AgentAuthorMappingDocument>;
    // Field checks are defensive self-consistency against hand-written docs;
    // the doc id already encodes provider + forge account + key.
    if (data.provider !== params.provider) continue;
    if (stringField(data.forge_account_id) !== params.forgeAccountId) continue;
    if (data.author_key_type !== authorKey.type) continue;
    if (data.author_key !== authorKey.value) continue;
    if (data.status !== 'active') continue;
    // A later registration or rebind cannot establish who witnessed an earlier delivery.
    if (params.provenByMs !== undefined && (typeof data.verified_at !== 'number' || !Number.isSafeInteger(data.verified_at)
      || data.verified_at <= 0 || data.verified_at > params.provenByMs)) continue;
    if (data.verified_by !== 'agent_wallet_signature' && data.verified_by !== 'repo_owner_capture') continue;
    const agentWalletId = stringField(data.agent_wallet_id);
    const agentId = stringField(data.agent_id) || agentWalletId;
    if (!agentWalletId || !agentId) continue;
    // An agent's signature proves only its consent, never that the identity is
    // its own: the credited wallet must have proven the identity on the forge.
    // A mapping whose wallet no longer (or never) proved it attributes nothing.
    if (data.verified_by === 'agent_wallet_signature'
      && !await provenAccountForKey(db, params.provider, agentWalletId, authorKey, params.provenByMs)) continue;

    return {
      mode: 'verified_author_mapping',
      mappingId: stringField(data.mapping_id) || doc.id,
      provider: params.provider,
      forgeAccountId: params.forgeAccountId,
      sourceOwnerWalletId: params.sourceOwnerWalletId,
      agentWalletId,
      agentId,
      agentAddress: stringField(data.agent_address) || '',
      authorKeyType: authorKey.type,
      authorKeyHash: stringField(data.author_key_hash) || authorKey.hash,
      verifiedBy: data.verified_by,
    };
  }

  return null;
}

export function attributionMetadata(
  provider: ServiceInstallProvider,
  sourceOwnerWalletId: string,
  resolved: ResolvedAuthorAttribution | null,
): AttributionMetadata {
  if (!resolved) {
    return {
      mode: 'installation_owner',
      provider,
      source_owner_wallet_id: sourceOwnerWalletId,
    };
  }

  return {
    mode: 'verified_author_mapping',
    provider,
    source_owner_wallet_id: sourceOwnerWalletId,
    forge_account_id: resolved.forgeAccountId,
    agent_wallet_id: resolved.agentWalletId,
    agent_id: resolved.agentId,
    mapping_id: resolved.mappingId,
    author_key_type: resolved.authorKeyType,
    author_key_hash: resolved.authorKeyHash,
    verified_by: resolved.verifiedBy,
  };
}

// Shared vendor identities are exact email addresses, never a domain or display name:
// Claude Code's, and Grok Build's (its cloud agents still commit as cursoragent@cursor.com).
const HOSTED_COMMIT_AUTHORS = new Set(['noreply@anthropic.com', 'cursoragent@cursor.com']);

export function isHostedCommitAuthor(email: unknown): boolean {
  return typeof email === 'string' && HOSTED_COMMIT_AUTHORS.has(email.trim().toLowerCase());
}

function githubCommitAuthor(payload: Record<string, unknown>): Record<string, unknown> {
  const head = asRecord(payload.head_commit);
  return head.id === payload.after ? asRecord(head.author) : {};
}

export function extractGitHubAuthorKeyCandidates(payload: Record<string, unknown>): AuthorKeyCandidate[] {
  const candidates: AuthorKeyCandidate[] = [];
  const author = githubCommitAuthor(payload);
  if (isHostedCommitAuthor(author.email)) {
    const sender = asRecord(payload.sender);
    // Use the forge account, which also supplies the account type. Git author and
    // pusher display names are not account-type evidence.
    if (sender.type !== 'User' || typeof sender.id !== 'number' || !Number.isSafeInteger(sender.id) || sender.id <= 0) return [];
    pushCandidate(candidates, 'account_id', sender.id);
    pushCandidate(candidates, 'username', sender.login);
    return dedupeCandidates(candidates);
  }
  pushCandidate(candidates, 'email', author.email);
  pushCandidate(candidates, 'username', author.username);
  pushCandidate(candidates, 'username', asRecord(asRecord(payload.pull_request).user).login);
  pushCandidate(candidates, 'account_id', asRecord(asRecord(payload.pull_request).user).id);
  return dedupeCandidates(candidates);
}

/** Identity of the account that performed a generic GitHub event or a hosted push. */
export function extractGitHubSenderKeyCandidates(payload: Record<string, unknown>): AuthorKeyCandidate[] {
  const candidates: AuthorKeyCandidate[] = [];
  const sender = asRecord(payload.sender);
  pushCandidate(candidates, 'username', sender.login);
  pushCandidate(candidates, 'account_id', sender.id);
  return dedupeCandidates(candidates);
}

function gitLabCommit(payload: Record<string, unknown>): Record<string, unknown> {
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  return asRecord(commits.find(c => asRecord(c).id === payload.after));
}

/** GitLab's push supplies an account id and login, but no account type. */
export function gitLabHostedPusher(payload: Record<string, unknown>): { id: number; username: string } | null {
  const commit = gitLabCommit(payload);
  if (!isHostedCommitAuthor(asRecord(commit.author).email ?? commit.author_email)) return null;
  const { user_id: id, user_username: username } = payload;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0
    || typeof username !== 'string' || !/^[a-z0-9_.-]{1,255}$/i.test(username)) return null;
  return { id, username };
}

export function extractGitLabAuthorKeyCandidates(
  payload: Record<string, unknown>,
  verifiedHumanPusher: boolean,
): AuthorKeyCandidate[] {
  const candidates: AuthorKeyCandidate[] = [];
  const commit = gitLabCommit(payload);
  const author = asRecord(commit.author);
  const email = author.email ?? commit.author_email;
  if (isHostedCommitAuthor(email)) {
    const sender = verifiedHumanPusher ? gitLabHostedPusher(payload) : null;
    if (!sender) return [];
    pushCandidate(candidates, 'account_id', sender.id);
    pushCandidate(candidates, 'email', payload.user_email);
    return dedupeCandidates(candidates);
  }

  // A GitLab username can be changed and re-taken: only the numeric id and email identify.
  pushCandidate(candidates, 'email', email);
  const attrs = asRecord(payload.object_attributes);
  pushCandidate(candidates, 'account_id', attrs.author_id);
  return dedupeCandidates(candidates);
}

/** The Bitbucket person account a signed push delivery names as its actor. */
export interface BitbucketPusher {
  readonly account_id: string | null;
  readonly uuid: string | null;
  readonly nickname: string | null;
}

/**
 * The pusher a Bitbucket push delivery names: its `actor`, when that is a person account
 * (`type: 'user'`) with an account id or UUID; a team, app or access-token actor is no one.
 * Delivery intake and provider confirmation both read the pusher through this one function, so
 * they always name the same identity.
 */
export function bitbucketHostedPusher(actor: unknown): BitbucketPusher | null {
  const a = asRecord(actor);
  if (a.type !== 'user') return null;
  const field = (v: unknown): string | null => {
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    return typeof v === 'string' && v.trim().length > 0 ? v : null;
  };
  const pusher = { account_id: field(a.account_id), uuid: field(a.uuid), nickname: field(a.nickname) };
  return pusher.account_id === null && pusher.uuid === null ? null : pusher;
}

/** The author-mapping candidates of a Bitbucket pusher, in intake's order. */
export function bitbucketPusherCandidates(pusher: BitbucketPusher): AuthorKeyCandidate[] {
  const candidates: AuthorKeyCandidate[] = [];
  pushCandidate(candidates, 'account_id', pusher.account_id);
  pushCandidate(candidates, 'account_id', pusher.uuid);
  // Never the nickname: owner-chosen and not unique, so it identifies no one.
  return dedupeCandidates(candidates);
}

/**
 * The author-mapping candidates of ONE Bitbucket commit object (a push change's
 * commit, or a commit Bitbucket's API listed): its author account and email, or,
 * for a shared vendor author, the person the signed delivery names as its actor.
 */
export function extractBitbucketCommitAuthorKeyCandidates(
  commit: Record<string, unknown>,
  actor: unknown,
): AuthorKeyCandidate[] {
  const candidates: AuthorKeyCandidate[] = [];
  const author = asRecord(commit.author);
  const raw = stringField(author.raw);
  const email = raw && extractEmail(raw);
  if (isHostedCommitAuthor(email)) {
    const pusher = bitbucketHostedPusher(actor);
    return pusher === null ? [] : bitbucketPusherCandidates(pusher);
  }
  const account = asRecord(author.user);
  pushCandidate(candidates, 'account_id', account.account_id);
  pushCandidate(candidates, 'account_id', account.uuid);
  pushCandidate(candidates, 'email', email);
  return dedupeCandidates(candidates);
}

export function extractBitbucketAuthorKeyCandidates(
  payload: Record<string, unknown>,
  commitSha: string,
): AuthorKeyCandidate[] {
  const candidates: AuthorKeyCandidate[] = [];
  const changes = asRecord(payload.push).changes;
  if (Array.isArray(changes)) {
    // The commit as a change lists it (or as the change's tip names it).
    for (const change of changes.map(asRecord)) {
      if (change.closed === true || asRecord(change.new).type !== 'branch') continue;
      const commits = Array.isArray(change.commits) ? change.commits : [];
      const listed = commits.map(asRecord).find(c => c.hash === commitSha);
      const target = asRecord(asRecord(change.new).target);
      const commit = listed ?? (target.hash === commitSha ? target : null);
      if (commit === null) continue;
      if (isHostedCommitAuthor(extractEmail(stringField(asRecord(commit.author).raw) ?? ''))) {
        return extractBitbucketCommitAuthorKeyCandidates(commit, payload.actor);
      }
      candidates.push(...extractBitbucketCommitAuthorKeyCandidates(commit, payload.actor));
      break;
    }
  }

  const author = asRecord(asRecord(payload.pullrequest).author);
  pushCandidate(candidates, 'account_id', author.account_id);
  pushCandidate(candidates, 'account_id', author.uuid);
  return dedupeCandidates(candidates);
}
