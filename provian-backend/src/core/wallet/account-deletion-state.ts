import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DocumentSnapshot, Firestore } from 'firebase-admin/firestore';
import { encodePrivateRecord } from '../provenance/private-store';
import { privateRetentionKey } from '../provenance/private-retention';

export const ACCOUNT_DELETION_JOBS = 'account_deletion_jobs_v1';
export const ACCOUNT_DELETION_FENCE = 'account_deletion_pending';

function mac(domain: string, value: string): string {
  return createHmac('sha256', privateRetentionKey()).update(domain).update('\0').update(value).digest('hex');
}

export function accountDeletionSubject(user: DocumentSnapshot): { userId: string; generation: string } | null {
  const generation = user.createTime;
  return user.exists && generation ? { userId: user.id, generation: `${generation.seconds}:${generation.nanoseconds}` } : null;
}

export function accountDeletionJobId(account: { userId: string; generation: string }): string {
  return mac('account-deletion-job:v2', JSON.stringify([account.userId, account.generation]));
}

function receiptFor(jobId: string): string {
  return `${jobId}.${mac('account-deletion-receipt:v2', jobId)}`;
}

function receiptJob(receipt: string): string | null {
  if (!/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(receipt)) return null;
  const jobId = receipt.slice(0, 64);
  return timingSafeEqual(Buffer.from(receipt), Buffer.from(receiptFor(jobId))) ? jobId : null;
}

/** Record this on the device before it sends the deletion request so a lost reply can be recovered. */
export async function prepareAccountDeletionReceipt(db: Firestore, userId: string): Promise<string | null> {
  const account = accountDeletionSubject(await db.collection('users').doc(userId).get());
  return account ? receiptFor(accountDeletionJobId(account)) : null;
}

/** A receipt permits reading one opaque job's state even after signing credentials are removed. */
export async function readAccountDeletionState(db: Firestore, receipt: string): Promise<'pending' | 'deleted' | null> {
  const jobId = receiptJob(receipt);
  if (!jobId) return null;
  const state: unknown = (await db.collection(ACCOUNT_DELETION_JOBS).doc(jobId).get()).get('state');
  return state === 'pending' || state === 'deleted' ? state : null;
}

/** Admit only the exact account generation. Enqueue and both credential fences commit together. */
export async function beginAccountDeletion(
  db: Firestore, userId: string, receipt: string, nowMs = Date.now(),
): Promise<'pending' | 'deleted' | null> {
  const jobId = receiptJob(receipt);
  if (!jobId) return null;
  const user = db.collection('users').doc(userId);
  const auth = db.collection('auth_secrets').doc(userId);
  const job = db.collection(ACCOUNT_DELETION_JOBS).doc(jobId);
  return db.runTransaction(async tx => {
    const [userSnapshot, authSnapshot, jobSnapshot] = await tx.getAll(user, auth, job);
    const account = accountDeletionSubject(userSnapshot);
    if (!account || accountDeletionJobId(account) !== jobId || !authSnapshot.exists) return null;
    const state: unknown = jobSnapshot.get('state');
    if (state === 'pending' || state === 'deleted') return state;
    if (jobSnapshot.exists || userSnapshot.get(ACCOUNT_DELETION_FENCE) || authSnapshot.get(ACCOUNT_DELETION_FENCE)) {
      throw new Error('Account deletion state is inconsistent');
    }
    tx.create(job, {
      state: 'pending', due_at_ms: nowMs, created_at_ms: nowMs,
      subject: encodePrivateRecord(ACCOUNT_DELETION_JOBS, jobId, { ...account, phase: 'revoke_devices', after: null }),
    });
    tx.update(user, { [ACCOUNT_DELETION_FENCE]: true });
    tx.update(auth, { [ACCOUNT_DELETION_FENCE]: true });
    return 'pending';
  });
}
