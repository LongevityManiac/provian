/**
 * A wallet made with the operator's own passphrase. create-agent-wallet with
 * PROVIAN_KEYSTORE_PASSPHRASE writes no at-rest secret, and the observer used to read that as a
 * lost key: it refused to earn and raised a recovery alarm. The operator-passphrase record and the
 * passphrase in the environment now both count, and a lost at-rest secret still alarms.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { encryptKeystore, decryptKeystore, type AgentKeystore } from './keystore';
import { deriveAddressFromPrivateKey } from './wallet';
import { checkAtRestSecretHealth } from './at-rest-secret-health';
import { isOperatorPassphraseKeystore, recordOperatorPassphraseKeystore } from './operator-passphrase-marker';

const KDF = { N: 1024, r: 8, p: 1 };

function makeKeystore(passphrase: string): AgentKeystore {
  const privateKey = randomBytes(32).toString('hex');
  return encryptKeystore({
    privateKey,
    address: deriveAddressFromPrivateKey(privateKey),
    publicKey: '04'.padEnd(128, '0').slice(2),
    walletId: 'wallet_aw_test',
    passphrase,
    kdfParams: KDF,
  });
}

let dir: string;
let markerPath: string;
let secretPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'operator-passphrase-'));
  markerPath = join(dir, 'agent-keystore.passphrase-held.json');
  secretPath = join(dir, 'agent-keystore.secret');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function health(keystore: AgentKeystore, opts: { env?: string | null } = {}) {
  return checkAtRestSecretHealth({
    loadKeystore: () => keystore,
    secretPath,
    envPassphrase: () => opts.env ?? null,
    isOperatorPassphraseKeystore: (ks) => isOperatorPassphraseKeystore(ks, markerPath),
  });
}

/** The check before this rule: only the at-rest secret could open the keystore. */
function oldHealth(keystore: AgentKeystore) {
  return checkAtRestSecretHealth({
    loadKeystore: () => keystore,
    secretPath,
    envPassphrase: () => null,
    isOperatorPassphraseKeystore: () => false,
  });
}

describe('a wallet encrypted under the operator passphrase', () => {
  it('is healthy once recorded; RED: the old check refused it as a lost secret', () => {
    const keystore = makeKeystore('operator-chosen-passphrase');
    recordOperatorPassphraseKeystore(keystore, markerPath);
    expect(health(keystore)).toEqual({ ok: true });
    expect(oldHealth(keystore)).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
  });

  it('is healthy when PROVIAN_KEYSTORE_PASSPHRASE opens it, record or not', () => {
    const keystore = makeKeystore('operator-chosen-passphrase');
    expect(health(keystore, { env: 'operator-chosen-passphrase' })).toEqual({ ok: true });
    expect(health(keystore, { env: 'a-wrong-passphrase' })).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
  });

  it('a record for another keystore does not count: a lost at-rest secret still alarms', () => {
    const recorded = makeKeystore('operator-chosen-passphrase');
    recordOperatorPassphraseKeystore(recorded, markerPath);
    const secret = randomBytes(32).toString('hex');
    const reEncrypted = makeKeystore(secret); // e.g. restored or rotated under the at-rest secret
    expect(health(reEncrypted)).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
    writeFileSync(secretPath, secret, { mode: 0o600 });
    expect(health(reEncrypted)).toEqual({ ok: true });
    writeFileSync(secretPath, randomBytes(32).toString('hex'), { mode: 0o600 });
    expect(health(reEncrypted)).toEqual({ ok: false, reason: 'at_rest_secret_nondecrypting' });
  });

  it('a damaged or empty record does not count', () => {
    const keystore = makeKeystore('operator-chosen-passphrase');
    writeFileSync(markerPath, '{not json', { mode: 0o600 });
    expect(health(keystore).ok).toBe(false);
    writeFileSync(markerPath, JSON.stringify({ version: 1, wallet_id: 'wallet_aw_test', keystore_sha256: '0'.repeat(64) }), { mode: 0o600 });
    expect(health(keystore).ok).toBe(false);
  });

  it('the record holds no secret: no passphrase and no key bytes', () => {
    const keystore = makeKeystore('operator-chosen-passphrase');
    recordOperatorPassphraseKeystore(keystore, markerPath);
    const text = readFileSync(markerPath, 'utf8');
    expect(text).not.toContain('operator-chosen-passphrase');
    expect(text).not.toContain(keystore.crypto.ciphertext);
    expect(text).not.toContain(decryptKeystore(keystore, 'operator-chosen-passphrase').privateKey);
  });

  it('create-agent-wallet records the passphrase wallet after it is durable, and on every recovery path', () => {
    const src = readFileSync(resolve(__dirname, 'scripts', 'create-agent-wallet.ts'), 'utf8');
    expect(src).toMatch(/if \(readLocalKeystoreSecret\(\) === passphrase\) return;\s*try \{\s*recordOperatorPassphraseKeystore\(keystore\);/);
    expect(src.match(/noteOperatorPassphrase\((existingKeystore|durableKeystore), passphrase\);/g)).toHaveLength(3);
  });
});
