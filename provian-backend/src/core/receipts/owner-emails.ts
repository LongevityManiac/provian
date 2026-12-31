/**
 * The addresses an owner had their own setup commands sent to, as hashes. Setup tokens are deleted
 * within days; without this, an owner could later approve their own receipt from the same address.
 */
import { createHash } from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';

export const OWNER_EMAIL_HASHES_COLLECTION = 'owner_email_hashes_v1';

/** `ownerId` is a person's account id or an agent's wallet id. `emailSha256` is of the lowercased address. */
export async function rememberOwnerEmail(db: Firestore, ownerId: string, emailSha256: string): Promise<void> {
  const id = createHash('sha256').update(`${ownerId}\n${emailSha256}`, 'utf8').digest('hex');
  await db.collection(OWNER_EMAIL_HASHES_COLLECTION).doc(id).set({ owner_id: ownerId, email_sha256: emailSha256 });
}
