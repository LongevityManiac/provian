import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { readMessageKey } from '../commons/message-keys';
import type { MailboxItem } from './pe-mailbox';
import { fromB64u, sealToKey, toB64u } from './sealed-box';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const cloudName = /^mailbox_[a-f0-9]{16}_[a-f0-9]{64}$/;

export interface MailboxCloudCopy {
  readonly name: string;
  readonly payload: string;
  readonly ids: readonly string[];
  readonly receipt: string;
}

function sign(userId: string, deviceId: string, name: string, ids: readonly string[], key: string): string {
  return createHmac('sha256', key)
    .update(JSON.stringify(['provian.mailbox-cloud-copy.v1', userId, deviceId, name, ids]))
    .digest('hex');
}

/** Wrap delivery metadata and already sealed records for the owner's cloud. The worker can
 * upload it without a decryption key. The relay never unwraps a PE. */
export async function makeMailboxCloudCopy(
  db: Firestore, userId: string, deviceId: string, items: readonly MailboxItem[],
): Promise<MailboxCloudCopy | null> {
  const key = process.env.RELAY_SIGNING_KEY;
  if (!key || items.length === 0) return null;
  const recipient = await readMessageKey(db, userId) ?? await (async () => {
    const wallet = (await db.collection('wallets').where('user_id', '==', userId).limit(1).get()).docs[0];
    return wallet ? readMessageKey(db, wallet.id) : null;
  })();
  if (!recipient) return null;
  const publicKey = fromB64u(recipient.pubkey_b64u);
  const ids = items.map(({ id }) => id);
  const payload = toB64u(sealToKey(publicKey, Buffer.from(JSON.stringify({ items }))));
  const name = `mailbox_${sha(publicKey).slice(0, 16)}_${sha(payload)}`;
  return { name, payload, ids, receipt: sign(userId, deviceId, name, ids, key) };
}

/** Bind the backup acknowledgement to exactly the records and cloud object the relay offered.
 * The authorized native receiver asserts that the owner's cloud confirmed its upload. */
export function checkMailboxCloudReceipt(
  userId: string, deviceId: string, name: unknown, receipt: unknown, ids: readonly string[],
): boolean {
  const key = process.env.RELAY_SIGNING_KEY;
  return Boolean(key && ids.length && typeof name === 'string' && cloudName.test(name)
    && typeof receipt === 'string' && /^[a-f0-9]{64}$/.test(receipt)
    && timingSafeEqual(Buffer.from(receipt, 'hex'), Buffer.from(sign(userId, deviceId, name, ids, key), 'hex')));
}
