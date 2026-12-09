import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { FieldPath, FieldValue, type Firestore } from 'firebase-admin/firestore';
import { isValidFirestoreDocumentId } from '../../firestore-document-id';
import { credentialPassKey, ReadPassStore, readPassEnabled } from '../auth/read-pass';
import { ACCOUNT_DELETION_FENCE } from '../wallet/account-deletion-state';
import { deviceSecretDocId, DEVICE_AUTH_SECRETS_COLLECTION, MAX_DEVICE_SECRETS_PER_USER } from '../wallet/device-auth-secrets';
import { isMobileMeterDeviceId } from './mobile-meter-admission';

const FIELD = 'mobile_mailbox_credentials';
const RENEW_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const deviceKey = (device: string) => digest(device).slice(0, 40);
type Grant = { hash: string; issued_at?: number; expires_at?: number; device_scope: boolean; cloud_backup?: boolean };
type Principal = { userId: string; deviceId: string; cloudBackup: boolean };
const readPasses = new ReadPassStore<Principal & { expiresAt?: number }>(20_000);

/** The token includes a lookup label. Only its independent random verifier is secret. */
export async function issueMailboxCredential(
  db: Firestore, userId: string, deviceId: string, cloudBackup = false, now = Date.now(),
) {
  if (!isValidFirestoreDocumentId(userId) || !isMobileMeterDeviceId(deviceId)) return null;
  const secret = randomBytes(32).toString('base64url');
  const account = db.collection('auth_secrets').doc(userId);
  const session = db.collection(DEVICE_AUTH_SECRETS_COLLECTION).doc(deviceSecretDocId(userId, deviceId));
  const accepted = await db.runTransaction(async tx => {
    const [auth, ownDevice] = await Promise.all([tx.get(account), tx.get(session)]);
    if (!auth.exists || auth.get(ACCOUNT_DELETION_FENCE) === true) return false;
    const grants: Record<string, Grant> = auth.get(FIELD) ?? {};
    const retained = Object.entries(grants).filter(([id, grant]) => id !== deviceKey(deviceId)
      && (grant.expires_at === undefined || grant.expires_at > now))
      .sort((a, b) => (b[1].issued_at ?? 0) - (a[1].issued_at ?? 0)).slice(0, MAX_DEVICE_SECRETS_PER_USER - 1);
    tx.update(account, {
      [FIELD]: Object.fromEntries([...retained, [deviceKey(deviceId), {
        hash: digest(secret), issued_at: now, device_scope: ownDevice.exists, cloud_backup: cloudBackup,
      }]]),
    });
    return true;
  });
  if (!accepted) return null;
  readPasses.deleteWhere(principal => principal.userId === userId && principal.deviceId === deviceId);
  return {
    credential: `mb1.${Buffer.from(userId).toString('base64url')}.${deviceId}.${secret}`,
    scope: digest(userId),
    renew_at_ms: now + RENEW_AFTER_MS,
  };
}

/** This verifier is used solely by native mailbox receipt endpoints. */
export async function verifyMailboxCredential(
  db: Firestore, header: string | undefined, readOnly = false, now = Date.now(),
): Promise<Principal | null> {
  const match = header?.match(/^Bearer mb1\.([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_-]{43})$/);
  if (match === undefined || match === null) return null;
  const userId = Buffer.from(match[1], 'base64url').toString('utf8');
  if (!isValidFirestoreDocumentId(userId) || Buffer.from(userId).toString('base64url') !== match[1]) return null;
  const passKey = credentialPassKey(match[0]);
  if (readOnly && readPassEnabled()) {
    const pass = readPasses.get(passKey, now);
    if (pass && (pass.expiresAt === undefined || pass.expiresAt > now)) {
      return { userId: pass.userId, deviceId: pass.deviceId, cloudBackup: pass.cloudBackup };
    }
  }
  const auth = await db.collection('auth_secrets').doc(userId).get();
  if (!auth.exists || auth.get(ACCOUNT_DELETION_FENCE) === true) return null;
  const grant: Grant | undefined = auth.get(new FieldPath(FIELD, deviceKey(match[2])));
  if (!grant || (grant.expires_at !== undefined && grant.expires_at <= now) || !/^[a-f0-9]{64}$/.test(grant.hash)
    || !timingSafeEqual(Buffer.from(grant.hash, 'hex'), Buffer.from(digest(match[3]), 'hex'))) return null;
  if (grant.device_scope) {
    const session = await db.collection(DEVICE_AUTH_SECRETS_COLLECTION).doc(deviceSecretDocId(userId, match[2])).get();
    if (!session.exists) return null;
  }
  const principal = { userId, deviceId: match[2], cloudBackup: grant.cloud_backup === true };
  if (readPassEnabled()) readPasses.set(passKey, { ...principal, expiresAt: grant.expires_at }, now);
  return principal;
}

/** Also remove a legacy phone's receipt-only credential when its device is signed out. */
export async function revokeMailboxCredential(db: Firestore, userId: string, deviceId: string): Promise<boolean> {
  const account = db.collection('auth_secrets').doc(userId);
  const field = new FieldPath(FIELD, deviceKey(deviceId));
  const revoked = await db.runTransaction(async tx => {
    const auth = await tx.get(account);
    if (!auth.get(field)) return false;
    tx.update(account, field, FieldValue.delete());
    return true;
  });
  readPasses.deleteWhere(principal => principal.userId === userId && principal.deviceId === deviceId);
  return revoked;
}
