/**
 * Does the relay already know that this email address belongs to the receipt's own owner?
 *
 * An owner's address reaches the relay in three ways: a code host verified it on their linked
 * account, a setup command of theirs was sent to it, or it accepted a link with their agent. A
 * match means the approval is the owner approving their own work: it is recorded and mints nothing.
 * A read that fails throws, so an approval is never minted on an unanswered question.
 */
import { createHash } from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { FORGE_IDENTITY_LINKS_COLLECTION, GITHUB_WALLET_LINKS_COLLECTION } from '../agent-attribution/author-mappings';
import { OWNER_EMAIL_HASHES_COLLECTION } from './owner-emails';
import type { ReceiptAnswerRow, ReceiptRow } from './store';

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

interface OwnerIds { readonly wallets: ReadonlySet<string>; readonly users: ReadonlySet<string> }

const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** Every wallet and account the relay knows belongs to the receipt's owner. */
async function ownerIdsOf(db: Firestore, receipt: Pick<ReceiptRow, 'wallet_id' | 'actor_id' | 'issuer_kind'>): Promise<OwnerIds> {
  const wallets = new Set([receipt.wallet_id]);
  const users = new Set<string>();
  if (receipt.issuer_kind === 'person') users.add(receipt.actor_id);
  else {
    const agent = (await db.collection('agent_wallets').doc(receipt.wallet_id).get()).data();
    const human = text(agent?.linked_human_user_id);
    if (human !== null) users.add(human);
  }
  for (const user of users) {
    wallets.add(user);
    const [own, agents] = await Promise.all([
      db.collection('wallets').where('user_id', '==', user).get(),
      db.collection('agent_wallets').where('linked_human_user_id', '==', user).get(),
    ]);
    for (const doc of [...own.docs, ...agents.docs]) wallets.add(doc.id);
  }
  return { wallets, users };
}

export async function emailBelongsToOwner(
  db: Firestore,
  receipt: Pick<ReceiptRow, 'wallet_id' | 'actor_id' | 'issuer_kind'>,
  email: Pick<ReceiptAnswerRow, 'email_sha256' | 'forge_email_sha256'>,
): Promise<boolean> {
  const { wallets, users } = await ownerIdsOf(db, receipt);
  const owns = (wallet: unknown, user: unknown): boolean => wallets.has(text(wallet) ?? '') || users.has(text(user) ?? '');

  for (const wallet of wallets) {
    for (const collection of [GITHUB_WALLET_LINKS_COLLECTION, FORGE_IDENTITY_LINKS_COLLECTION]) {
      const links = await db.collection(collection).where('wallet_id', '==', wallet).get();
      if (links.docs.some((d) => {
        const hashes: unknown = d.data().verified_email_hashes;
        return Array.isArray(hashes) && email.forge_email_sha256 !== null && hashes.includes(email.forge_email_sha256);
      })) return true;
    }
  }
  const setups = await db.collection(OWNER_EMAIL_HASHES_COLLECTION).where('email_sha256', '==', email.email_sha256).get();
  if (setups.docs.some((d) => owns(d.data().owner_id, d.data().owner_id))) return true;
  // A setup email from before those were kept: its token still names the address for a while.
  const tokens = await db.collection('setup_tokens').where('email_hash', '==', email.email_sha256).get();
  if (tokens.docs.some((d) => owns(d.data().agent_wallet_id, d.data().user_id))) return true;
  // Invites keep the address as it was typed, so each of the owner's is read and compared lowercased.
  const invites = await Promise.all([
    ...[...wallets].map((id) => db.collection('agent_invites').where('agent_wallet_id', '==', id).get()),
    ...[...users].map((id) => db.collection('agent_invites').where('accepted_by_user_id', '==', id).get()),
  ]);
  return invites.some((found) => found.docs.some((d) => {
    const { status, email: typed }: { status?: unknown; email?: unknown } = d.data();
    return status === 'accepted' && typeof typed === 'string' && sha256(typed.trim().toLowerCase()) === email.email_sha256;
  }));
}
