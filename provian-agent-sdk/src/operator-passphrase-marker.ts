/**
 * operator-passphrase-marker — a record that this machine's agent wallet keystore is encrypted under
 * a passphrase its operator chose, not under the machine-local at-rest secret.
 *
 * `create-agent-wallet` with PROVIAN_KEYSTORE_PASSPHRASE (or a typed passphrase) encrypts the key
 * under that passphrase and writes no `agent-keystore.secret`: the operator holds the passphrase, so
 * nothing was lost and the observer earns without it (at-rest-secret-health.ts). Without this record
 * the observer could not tell that keystore from one whose at-rest secret was lost.
 *
 * The record holds no secret: the wallet id and address it applies to. It is not tied to the
 * encrypted bytes, because the keystore is re-encrypted under the same passphrase in ordinary use
 * (the Recourse binding adds its recovery material right after the wallet is created). SDK 1.20.3
 * wrote a hash of the encrypted key instead of the address; such a record still names its wallet.
 * A record is read only from a regular file owned by this user that no other user can write.
 *
 * A record must never outlive the passphrase it describes, or it would hide a lost at-rest secret.
 * So whenever the keystore is saved and the at-rest secret beside it opens it (a restore, a rotation,
 * a wallet made under that secret), the record is deleted (`settleRecordAfterKeystoreSave`, called
 * by saveKeystore), and the observer's start-up check deletes it the same way. A deletion that fails
 * is reported, never ignored.
 */

import * as fs from 'fs';
import * as path from 'path';
import { homedir } from 'os';
import { createHash } from 'crypto';
import type { AgentKeystore } from './keystore';

export const OPERATOR_PASSPHRASE_MARKER_PATH = path.join(homedir(), '.provian', 'agent-keystore.passphrase-held.json');

interface OperatorPassphraseMarker {
  readonly version: 1;
  readonly wallet_id: string;
  /** Absent in records written by SDK 1.20.3. */
  readonly address?: string;
  /** Present only in records written by SDK 1.20.3: a hash of the encrypted key when it was written. */
  readonly keystore_sha256?: string;
}

/** SDK 1.20.3's hash of a keystore's encrypted key (kept to write 1.20.3-shaped records in tests). */
export function keystoreCiphertextDigest(keystore: AgentKeystore): string {
  return createHash('sha256')
    .update([keystore.wallet_id, keystore.address.toLowerCase(), keystore.crypto.ciphertext, keystore.crypto.iv, keystore.crypto.tag].join('\n'))
    .digest('hex');
}

/** Records that `keystore` is encrypted under the operator's own passphrase. */
export function recordOperatorPassphraseKeystore(
  keystore: AgentKeystore,
  markerPath: string = OPERATOR_PASSPHRASE_MARKER_PATH,
): void {
  const marker: OperatorPassphraseMarker = {
    version: 1,
    wallet_id: keystore.wallet_id,
    address: keystore.address.toLowerCase(),
  };
  fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
  const tmp = `${markerPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(marker, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, markerPath);
  try { fs.chmodSync(markerPath, 0o600); } catch { /* best effort on non-POSIX FS */ }
}

/** The record's text, or null when it is absent or not a file this user alone controls. Never throws. */
function readOwnedMarker(markerPath: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(markerPath, fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW));
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) return null;
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
      if (stat.mode & 0o022) return null;
    }
    return fs.readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

/**
 * True only when a record this user controls names this keystore: its wallet id, and its address (a
 * current record) or a 1.20.3 key hash (a record SDK 1.20.3 wrote, which names its wallet by id; the
 * hash itself goes stale at the first re-encryption under the same passphrase). Never throws.
 */
export function isOperatorPassphraseKeystore(
  keystore: AgentKeystore,
  markerPath: string = OPERATOR_PASSPHRASE_MARKER_PATH,
): boolean {
  const text = readOwnedMarker(markerPath);
  if (text === null) return false;
  try {
    const parsed = JSON.parse(text) as Partial<OperatorPassphraseMarker>;
    if (parsed.version !== 1 || typeof parsed.wallet_id !== 'string' || parsed.wallet_id !== keystore.wallet_id) return false;
    if (parsed.address !== undefined) {
      return typeof parsed.address === 'string' && parsed.address === keystore.address.toLowerCase();
    }
    return typeof parsed.keystore_sha256 === 'string' && /^[0-9a-f]{64}$/.test(parsed.keystore_sha256);
  } catch {
    return false;
  }
}

/**
 * Deletes the record: the keystore is now opened by the at-rest secret. Returns whether a record was
 * removed. Throws when a record exists and could not be removed, so the caller reports it.
 */
export function forgetOperatorPassphraseKeystore(markerPath: string = OPERATOR_PASSPHRASE_MARKER_PATH): boolean {
  try {
    fs.unlinkSync(markerPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** The record and the at-rest secret beside a keystore file (the defaults, for the default keystore). */
export function operatorPassphraseSiblings(keystorePath: string): { markerPath: string; secretPath: string } {
  const dir = path.dirname(keystorePath);
  return { markerPath: path.join(dir, 'agent-keystore.passphrase-held.json'), secretPath: path.join(dir, 'agent-keystore.secret') };
}

/**
 * Called after a keystore is saved: when an operator-passphrase record sits beside it and the at-rest
 * secret beside it opens the saved keystore, the key is under that secret now, so the record is
 * deleted; a later loss of the secret must alarm. Costs one decryption, and only when both a record
 * and a secret exist. Never throws: a failed deletion is reported through `error`.
 */
export function settleRecordAfterKeystoreSave(
  keystore: AgentKeystore,
  keystorePath: string,
  opens: (keystore: AgentKeystore, secret: string) => boolean,
  io: { readonly readSecret: (secretPath: string) => string | null; readonly error?: (line: string) => void },
): void {
  const { markerPath, secretPath } = operatorPassphraseSiblings(keystorePath);
  try {
    fs.lstatSync(markerPath);
  } catch {
    return; // no record
  }
  const secret = io.readSecret(secretPath);
  if (!secret || !opens(keystore, secret)) return;
  try {
    forgetOperatorPassphraseKeystore(markerPath);
  } catch (cause) {
    (io.error ?? ((line: string) => console.error(line)))(`[provian] The agent keystore is now under this machine's at-rest secret, but the outdated operator-passphrase record ${markerPath} could not be deleted (${(cause as Error).message}). Delete it by hand: while it exists, a lost at-rest secret would not raise the recovery alarm.`);
  }
}

/**
 * Called after the keystore beside `keystorePath` is replaced by a new key for the same wallet under the
 * same passphrase (a Recourse recovery: same wallet id, new address). When the record named the old
 * key, it is rewritten to name the new one, so the wallet keeps earning; the passphrase is still the
 * operator's. Idempotent (a record already naming the new key is left alone), never throws: a failed
 * write is reported through `error`.
 */
export function carryOperatorPassphraseRecord(
  oldKeystore: AgentKeystore,
  newKeystore: AgentKeystore,
  keystorePath: string,
  io: { readonly error?: (line: string) => void } = {},
): void {
  const { markerPath } = operatorPassphraseSiblings(keystorePath);
  if (newKeystore.wallet_id !== oldKeystore.wallet_id) return;
  if (isOperatorPassphraseKeystore(newKeystore, markerPath) || !isOperatorPassphraseKeystore(oldKeystore, markerPath)) return;
  try {
    recordOperatorPassphraseKeystore(newKeystore, markerPath);
  } catch (cause) {
    (io.error ?? ((line: string) => console.error(line)))(`[provian] The recovered agent key is under your own passphrase, but its record ${markerPath} could not be updated (${(cause as Error).message}); the observer will refuse to earn until \`create-agent-wallet\` is run again with that passphrase.`);
  }
}

/**
 * After `create-agent-wallet` makes or repairs a keystore under `passphrase`: a keystore under this
 * machine's at-rest secret drops any record (its storage changed); one under the operator's own
 * passphrase is recorded, and the operator is told to keep that passphrase safe.
 * Returns which it was. Failures to write or delete the record are reported through `error`.
 */
export function noteKeystorePassphraseSource(
  keystore: AgentKeystore,
  passphrase: string,
  io: {
    readonly localSecret: string | null;
    readonly markerPath?: string;
    readonly log?: (line: string) => void;
    readonly error?: (line: string) => void;
  },
): 'at_rest_secret' | 'operator_passphrase' {
  const markerPath = io.markerPath ?? OPERATOR_PASSPHRASE_MARKER_PATH;
  const log = io.log ?? ((line: string) => console.log(line));
  const error = io.error ?? ((line: string) => console.error(line));
  if (io.localSecret !== null && io.localSecret === passphrase) {
    try {
      forgetOperatorPassphraseKeystore(markerPath);
    } catch (cause) {
      error(`  Could not delete the outdated operator-passphrase record ${markerPath} (${(cause as Error).message}); delete it by hand.`);
    }
    return 'at_rest_secret';
  }
  try {
    recordOperatorPassphraseKeystore(keystore, markerPath);
  } catch (cause) {
    error(`  Could not record that this wallet uses your own passphrase (${(cause as Error).message}).`);
  }
  log('  This wallet is encrypted under your own passphrase. The observer earns without it; keep the');
  log('  passphrase safe, because nothing else on this machine opens the key.\n');
  return 'operator_passphrase';
}
