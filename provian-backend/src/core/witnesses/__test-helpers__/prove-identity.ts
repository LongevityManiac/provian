/**
 * Test helper: record that a wallet proved a forge identity, exactly as the
 * identity links the relay writes after the forge answered (GitHub sign-in link,
 * or the GitLab/Bitbucket identity proof). Suites that exercise attribution use
 * this instead of a hand-written row, so they bind to the one link shape the
 * resolver reads.
 */
import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { GITHUB_WALLET_LINKS } from '../github-identity-link';
import { forgeIdentityLinkId } from '../forge-identity';
import {
  FORGE_IDENTITY_LINKS_COLLECTION,
  createVerifiedAuthorMapping,
  provenEmailHash,
  type NormalizedAuthorKey,
} from '../../agent-attribution/author-mappings';
import type { ServiceInstallProvider } from '../service-installs';

interface DbLike {
  collection(name: string): unknown;
}

function collection(db: DbLike, name: string): { doc(id: string): { set(value: Record<string, unknown>): Promise<unknown> } } {
  return db.collection(name) as { doc(id: string): { set(value: Record<string, unknown>): Promise<unknown> } };
}

/** Prove one forge account for `walletId`: its id, optional login/uuid, and the emails the forge confirmed. */
export async function proveForgeAccountForTest(
  db: DbLike,
  provider: ServiceInstallProvider,
  walletId: string,
  account: { readonly accountId: string; readonly username?: string | null; readonly uuid?: string | null; readonly emails?: readonly string[] },
): Promise<void> {
  const emails = (account.emails ?? []).map(provenEmailHash).filter((h): h is string => h !== null);
  if (provider === 'github') {
    await collection(db, GITHUB_WALLET_LINKS).doc(`${account.accountId}_${walletId}`).set({
      github_id: account.accountId, github_login: account.username ?? `login-${account.accountId}`,
      wallet_id: walletId, verified_at: Date.now(), verified_by: 'github_user_oauth', revoked_at: null,
      verified_email_hashes: emails,
    });
    return;
  }
  await collection(db, FORGE_IDENTITY_LINKS_COLLECTION).doc(forgeIdentityLinkId(provider, account.accountId, walletId)).set({
    schema_version: 'forge-identity-link/v1', provider, account_id: account.accountId.toLowerCase(),
    uuid: account.uuid ?? null, username: account.username ?? null, verified_email_hashes: emails,
    wallet_id: walletId, verified_by: 'forge_user_token', verified_at: Date.now(), revoked_at: null,
  });
}

/** Prove exactly one author key for `walletId` (a synthetic account carries it when the key is not an account id). */
export async function proveAuthorKeyForTest(
  db: DbLike,
  provider: ServiceInstallProvider,
  walletId: string,
  key: NormalizedAuthorKey,
): Promise<void> {
  const synthetic = `acct-${crypto.createHash('sha256').update(`${walletId}|${key.hash}`).digest('hex').slice(0, 12)}`;
  if (key.type === 'account_id') {
    await proveForgeAccountForTest(db, provider, walletId, key.value.startsWith('{')
      ? { accountId: synthetic, uuid: key.value }
      : { accountId: key.value });
  } else if (key.type === 'username') {
    await proveForgeAccountForTest(db, provider, walletId, { accountId: provider === 'github' ? String(parseInt(key.hash.slice(0, 8), 16)) : synthetic, username: key.value });
  } else if (key.type === 'email') {
    await proveForgeAccountForTest(db, provider, walletId, { accountId: provider === 'github' ? String(parseInt(key.hash.slice(0, 8), 16)) : synthetic, emails: [key.value] });
  }
}

/** A verified mapping whose credited wallet has proven the key, as the registration route now requires. */
export async function createProvenAuthorMapping(
  db: Parameters<typeof createVerifiedAuthorMapping>[0],
  params: Parameters<typeof createVerifiedAuthorMapping>[1],
): ReturnType<typeof createVerifiedAuthorMapping> {
  await proveAuthorKeyForTest(db as unknown as DbLike, params.provider, params.agentWalletId, params.authorKey);
  return createVerifiedAuthorMapping(db, params);
}

export type { Firestore };
