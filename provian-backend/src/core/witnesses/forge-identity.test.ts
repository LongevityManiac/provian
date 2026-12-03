/**
 * Proving a GitLab or Bitbucket identity: only the forge's own answer to the
 * wallet's credential is recorded, never the wallet's claim, and the credential
 * itself is never kept.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { proveForgeIdentity, readForgeIdentity, revokeForgeIdentity } from './forge-identity';
import { makeWitnessFakeDeps } from './__test-helpers__/witness-fake-deps';
import { isPrivateCollection } from '../provenance/private-store';
import {
  FORGE_IDENTITY_LINKS_COLLECTION,
  identityProvenByWallet,
  normalizeAuthorKey,
} from '../agent-attribution/author-mappings';

const TOKEN = 'glpat-personal-token-0123456789';

function fakeForge(answers: Record<string, { status: number; body: unknown }>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
    const url = String(input);
    calls.push({ url, headers: { ...(init?.headers ?? {}) } });
    const hit = Object.entries(answers).find(([prefix]) => url.startsWith(prefix));
    const answer = hit ? hit[1] : { status: 404, body: {} };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const GITLAB_USER = { id: 501, username: 'Dev', state: 'active', email: 'dev@example.com', commit_email: 'dev@example.com' };
const GITLAB_DIRECTORY = [{ id: 501, username: 'Dev' }];

describe('GitLab identity proof', () => {
  it('records the account, its primary address and only the confirmed secondary ones; never the token', async () => {
    const { deps, store } = makeWitnessFakeDeps();
    const forge = fakeForge({
      'https://gitlab.com/api/v4/user/emails': { status: 200, body: [
        { email: 'work@example.com', confirmed_at: '2026-01-01T00:00:00Z' },
        { email: 'unconfirmed@example.com', confirmed_at: null },
      ] },
      'https://gitlab.com/api/v4/users?': { status: 200, body: GITLAB_DIRECTORY },
      'https://gitlab.com/api/v4/user': { status: 200, body: GITLAB_USER },
    });
    const result = await proveForgeIdentity(deps.db as unknown as Firestore, {
      provider: 'gitlab', walletId: 'wallet_dev', token: TOKEN, fetchImpl: forge.fetchImpl,
    });
    expect(result).toMatchObject({ ok: true, identity: { account_id: '501', username: 'dev', verified_emails: ['dev@example.com', 'work@example.com'] } });
    const links = [...store.get(FORGE_IDENTITY_LINKS_COLLECTION)!.values()];
    expect(links).toHaveLength(1);
    expect(JSON.stringify(links)).not.toContain(TOKEN);
    // The proof keeps no address in the clear, only the hash a commit author's email normalizes to.
    expect(JSON.stringify(links)).not.toContain('work@example.com');
    expect(forge.calls.every((c) => c.headers['PRIVATE-TOKEN'] === TOKEN || c.url.includes('/users?'))).toBe(true);
    const db = deps.db as unknown as Firestore;
    expect(await identityProvenByWallet(db, 'gitlab', 'wallet_dev', normalizeAuthorKey({ type: 'email', value: 'work@example.com' })!)).toBe(true);
    // RED: an address GitLab did not confirm proves nothing.
    expect(await identityProvenByWallet(db, 'gitlab', 'wallet_dev', normalizeAuthorKey({ type: 'email', value: 'unconfirmed@example.com' })!)).toBe(false);
    // Withdrawn, the proof proves nothing.
    expect(await revokeForgeIdentity(db, { provider: 'gitlab', walletId: 'wallet_dev', accountId: '501' })).toBe(true);
    expect(await identityProvenByWallet(db, 'gitlab', 'wallet_dev', normalizeAuthorKey({ type: 'email', value: 'work@example.com' })!)).toBe(false);
  });

  it('RED: a bot (project or group token) account, or one GitLab\'s directory does not list as a person, proves nothing', async () => {
    const { deps, store } = makeWitnessFakeDeps();
    const bot = fakeForge({
      'https://gitlab.com/api/v4/users?': { status: 200, body: GITLAB_DIRECTORY },
      'https://gitlab.com/api/v4/user': { status: 200, body: { ...GITLAB_USER, bot: true } },
    });
    expect(await proveForgeIdentity(deps.db as unknown as Firestore, { provider: 'gitlab', walletId: 'w', token: TOKEN, fetchImpl: bot.fetchImpl }))
      .toEqual({ ok: false, status: 403, error: 'forge_account_not_a_person' });
    const notListed = fakeForge({
      'https://gitlab.com/api/v4/users?': { status: 200, body: [] },
      'https://gitlab.com/api/v4/user': { status: 200, body: GITLAB_USER },
    });
    expect((await readForgeIdentity('gitlab', TOKEN, notListed.fetchImpl)).ok).toBe(false);
    const refused = fakeForge({ 'https://gitlab.com/api/v4/user': { status: 401, body: {} } });
    expect(await readForgeIdentity('gitlab', TOKEN, refused.fetchImpl)).toEqual({ ok: false, status: 403, error: 'forge_credential_refused' });
    expect(await readForgeIdentity('gitlab', 'short', refused.fetchImpl)).toEqual({ ok: false, status: 400, error: 'invalid_forge_credential' });
    expect(store.get(FORGE_IDENTITY_LINKS_COLLECTION)?.size ?? 0).toBe(0);
  });
});

describe('Bitbucket identity proof', () => {
  it('records a person account with its UUID and confirmed addresses; RED: a team account proves nothing', async () => {
    const { deps } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    const person = fakeForge({
      'https://api.bitbucket.org/2.0/user/emails': { status: 200, body: { values: [
        { email: 'Dev@Example.com', is_confirmed: true }, { email: 'pending@example.com', is_confirmed: false },
      ] } },
      'https://api.bitbucket.org/2.0/user': { status: 200, body: {
        type: 'user', account_id: '557058:abc', uuid: '{11111111-2222-3333-4444-555555555555}', nickname: 'dev',
      } },
    });
    const ok = await proveForgeIdentity(db, { provider: 'bitbucket', walletId: 'wallet_dev', token: 'dev:app-password-123', fetchImpl: person.fetchImpl });
    expect(ok).toMatchObject({ ok: true, identity: { account_id: '557058:abc', verified_emails: ['dev@example.com'] } });
    expect(person.calls[0].headers.Authorization).toBe(`Basic ${Buffer.from('dev:app-password-123').toString('base64')}`);
    const uuid = normalizeAuthorKey({ type: 'account_id', value: '{11111111-2222-3333-4444-555555555555}' })!;
    expect(await identityProvenByWallet(db, 'bitbucket', 'wallet_dev', uuid)).toBe(true);
    expect(await identityProvenByWallet(db, 'bitbucket', 'wallet_dev', normalizeAuthorKey({ type: 'email', value: 'pending@example.com' })!)).toBe(false);
    const team = fakeForge({ 'https://api.bitbucket.org/2.0/user': { status: 200, body: { type: 'team', account_id: 'x' } } });
    expect(await readForgeIdentity('bitbucket', 'token-123456789', team.fetchImpl))
      .toEqual({ ok: false, status: 403, error: 'forge_account_not_a_person' });
  });
});

describe('where proven identities are stored', () => {
  it('the proof collection is in the encrypted private store, like the author mappings it backs', () => {
    expect(isPrivateCollection(FORGE_IDENTITY_LINKS_COLLECTION)).toBe(true);
    expect(isPrivateCollection('agent_author_mappings')).toBe(true);
    // Control: an ordinary collection is not.
    expect(isPrivateCollection('forge_identity_links_v2_not_a_collection')).toBe(false);
  });
});
