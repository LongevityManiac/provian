/**
 * operator-passphrase-marker — a record that this machine's agent wallet keystore is encrypted under
 * a passphrase its operator chose, not under the machine-local at-rest secret.
 *
 * `create-agent-wallet` with PROVIAN_KEYSTORE_PASSPHRASE (or a typed passphrase) encrypts the key
 * under that passphrase and writes no `agent-keystore.secret`: the operator holds the passphrase.
 *
 * The record never makes the keystore healthy. Only a secret the observer can reach and that
 * actually opens the keystore does (at-rest-secret-health.ts). The record only lets the observer say
 * truthfully why it cannot open the key: the operator holds the passphrase, and the observer needs
 * it (PROVIAN_KEYSTORE_PASSPHRASE) to confirm the key still opens, instead of reporting a lost
 * at-rest secret.
 *
 * The record holds no secret: the wallet id and address it applies to. SDK 1.20.3 wrote a hash of the
 * encrypted key instead of the address; such a record applies only while the keystore still has
 * exactly those bytes. A record is read only from a regular file owned by this user that no other
 * user can write. Whenever the keystore turns out to be opened by the at-rest secret (a restore, a
 * rotation, a wallet made under that secret), the record is deleted, and a failed deletion is
 * reported, never ignored.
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
  /** Present only in records written by SDK 1.20.3: the hash of the exact encrypted key. */
  readonly keystore_sha256?: string;
}

/** SDK 1.20.3's hash of a keystore's encrypted key; it changes whenever the key is re-encrypted. */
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
 * True only when a record this user controls names this keystore: its wallet id, and its address
 * (a current record) or the hash of these exact encrypted bytes (a 1.20.3 record). Never throws.
 * This says who holds the passphrase. It never says the key opens.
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
      if (typeof parsed.address !== 'string' || parsed.address !== keystore.address.toLowerCase()) return false;
    }
    if (parsed.keystore_sha256 !== undefined) {
      if (parsed.keystore_sha256 !== keystoreCiphertextDigest(keystore)) return false;
    }
    return parsed.address !== undefined || parsed.keystore_sha256 !== undefined;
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

/**
 * After `create-agent-wallet` makes or repairs a keystore under `passphrase`: a keystore under this
 * machine's at-rest secret drops any record (its storage changed); one under the operator's own
 * passphrase is recorded, and the operator is told the observer needs that passphrase to earn.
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
  log('  This wallet is encrypted under your own passphrase. The observer earns only while it can open the key:');
  log('  set PROVIAN_KEYSTORE_PASSPHRASE in the environment the observer service runs with.\n');
  return 'operator_passphrase';
}
