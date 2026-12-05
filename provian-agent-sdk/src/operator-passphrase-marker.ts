/**
 * operator-passphrase-marker — a record that this machine's agent wallet keystore is encrypted under
 * a passphrase its operator chose, not under the machine-local at-rest secret.
 *
 * `create-agent-wallet` with PROVIAN_KEYSTORE_PASSPHRASE (or a typed passphrase) encrypts the key
 * under that passphrase and writes no `agent-keystore.secret`: the operator holds the passphrase.
 * Without this record the observer could not tell that keystore from one whose at-rest secret was
 * lost, so it refused to earn and raised a recovery alarm for a key nobody had lost.
 *
 * The record holds no secret: the wallet id and address it applies to. It is not tied to the
 * encrypted bytes, because the keystore is re-encrypted under the same passphrase in ordinary use
 * (the Recourse binding adds its recovery material right after the wallet is created). A keystore
 * later re-encrypted under the at-rest secret (restore, rotation) no longer needs the record: the
 * at-rest check deletes it the first time the at-rest secret opens the keystore, so a later loss of
 * that secret still alarms.
 */

import * as fs from 'fs';
import * as path from 'path';
import { homedir } from 'os';
import type { AgentKeystore } from './keystore';

export const OPERATOR_PASSPHRASE_MARKER_PATH = path.join(homedir(), '.provian', 'agent-keystore.passphrase-held.json');

interface OperatorPassphraseMarker {
  readonly version: 1;
  readonly wallet_id: string;
  /** Absent in records written by SDK 1.20.3, which named the wallet id alone for this purpose. */
  readonly address?: string;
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

/** True only when the record names this keystore's wallet (and address, when it records one). Never throws. */
export function isOperatorPassphraseKeystore(
  keystore: AgentKeystore,
  markerPath: string = OPERATOR_PASSPHRASE_MARKER_PATH,
): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Partial<OperatorPassphraseMarker>;
    return parsed.version === 1
      && typeof parsed.wallet_id === 'string'
      && parsed.wallet_id === keystore.wallet_id
      && (parsed.address === undefined
        || (typeof parsed.address === 'string' && parsed.address === keystore.address.toLowerCase()));
  } catch {
    return false;
  }
}

/** Deletes the record: the keystore is now opened by the at-rest secret. Never throws. */
export function forgetOperatorPassphraseKeystore(markerPath: string = OPERATOR_PASSPHRASE_MARKER_PATH): void {
  try { fs.unlinkSync(markerPath); } catch { /* absent already, or not ours to remove */ }
}
