/**
 * operator-passphrase-marker — a record that this machine's agent wallet keystore is encrypted under
 * a passphrase its operator chose, not under the machine-local at-rest secret.
 *
 * `create-agent-wallet` with PROVIAN_KEYSTORE_PASSPHRASE (or a typed passphrase) encrypts the key
 * under that passphrase and writes no `agent-keystore.secret`: the operator holds the passphrase.
 * Without this record the observer could not tell that keystore from one whose at-rest secret was
 * lost, so it refused to earn and raised a recovery alarm for a key nobody had lost.
 *
 * The record holds no secret: the wallet id and a hash of the keystore's encrypted key. It applies
 * only to the exact keystore it names; once the key is re-encrypted (restore, rotation) the hash no
 * longer matches and the record is ignored, so a later loss of the at-rest secret still alarms.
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
  readonly keystore_sha256: string;
}

/** A hash of the keystore's encrypted key, which changes whenever the key is re-encrypted. */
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
    keystore_sha256: keystoreCiphertextDigest(keystore),
  };
  fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
  const tmp = `${markerPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(marker, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, markerPath);
  try { fs.chmodSync(markerPath, 0o600); } catch { /* best effort on non-POSIX FS */ }
}

/** True only when the record names exactly this keystore. Never throws. */
export function isOperatorPassphraseKeystore(
  keystore: AgentKeystore,
  markerPath: string = OPERATOR_PASSPHRASE_MARKER_PATH,
): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Partial<OperatorPassphraseMarker>;
    return parsed.version === 1
      && parsed.wallet_id === keystore.wallet_id
      && parsed.keystore_sha256 === keystoreCiphertextDigest(keystore);
  } catch {
    return false;
  }
}
