/**
 * A wallet made with the operator's own passphrase, checked with real keystores, real scrypt and
 * real files. The rule: the observer's health check is healthy only when a secret it can reach
 * actually opens the keystore. The operator-passphrase record never makes a key healthy; it only
 * makes the refusal say that the operator holds the passphrase instead of that a secret was lost.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { encryptKeystore, initializeRecoveryKeystore, saveKeystore, type AgentKeystore } from './keystore';
import { deriveAddressFromPrivateKey } from './wallet';
import { checkAtRestSecretHealth, describeAtRestSecretFailure, relayRecoveryAlarmReason } from './at-rest-secret-health';
import {
  isOperatorPassphraseKeystore,
  keystoreCiphertextDigest,
  noteKeystorePassphraseSource,
  recordOperatorPassphraseKeystore,
} from './operator-passphrase-marker';

const KDF = { N: 1024, r: 8, p: 1 };
const OPERATOR = 'operator-chosen-passphrase';

function makeKeystore(passphrase: string, privateKey = randomBytes(32).toString('hex')): AgentKeystore {
  return encryptKeystore({
    privateKey,
    address: deriveAddressFromPrivateKey(privateKey),
    publicKey: '0'.repeat(128),
    walletId: 'wallet_aw_test',
    passphrase,
    kdfParams: KDF,
  });
}

let dir: string;
let markerPath: string;
let secretPath: string;
let keystorePath: string;
let logged: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'operator-passphrase-'));
  markerPath = join(dir, 'agent-keystore.passphrase-held.json');
  secretPath = join(dir, 'agent-keystore.secret');
  keystorePath = join(dir, 'agent-keystore.json');
  logged = [];
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** The real health check against the real files in `dir`; only the environment is supplied. */
function health(keystore: AgentKeystore, env: string | null = null) {
  saveKeystore(keystore, keystorePath);
  return checkAtRestSecretHealth({
    keystorePath,
    secretPath,
    markerPath,
    envPassphrase: () => env,
    log: (line) => logged.push(line),
  });
}

describe('a wallet encrypted under the operator passphrase', () => {
  it('a record alone is NOT healthy: the refusal says the operator holds the passphrase, never that it is lost', () => {
    const keystore = makeKeystore(OPERATOR);
    recordOperatorPassphraseKeystore(keystore, markerPath);
    const verdict = health(keystore);
    expect(verdict).toEqual({ ok: false, reason: 'operator_passphrase_unreachable' });
    if (!verdict.ok) {
      const text = describeAtRestSecretFailure(verdict.reason);
      expect(text).toMatch(/PROVIAN_KEYSTORE_PASSPHRASE/);
      expect(text).not.toMatch(/GONE/);
      expect(text).toMatch(/will NOT earn/);
      // The relay alarm records it among the reasons the relay accepts.
      expect(relayRecoveryAlarmReason(verdict.reason)).toBe('at_rest_secret_missing');
    }
  });

  it('is healthy when PROVIAN_KEYSTORE_PASSPHRASE opens it, record or not; a wrong one is not healthy', () => {
    const keystore = makeKeystore(OPERATOR);
    expect(health(keystore, OPERATOR)).toEqual({ ok: true });
    expect(health(keystore, 'a-wrong-passphrase')).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
    recordOperatorPassphraseKeystore(keystore, markerPath);
    expect(health(keystore, OPERATOR)).toEqual({ ok: true });
    expect(health(keystore, 'a-wrong-passphrase')).toEqual({ ok: false, reason: 'operator_passphrase_unreachable' });
  });

  it('stays healthy after the Recourse setup re-encrypts it, while the daemon can reach the passphrase', () => {
    const created = makeKeystore(OPERATOR);
    saveKeystore(created, keystorePath);
    recordOperatorPassphraseKeystore(created, markerPath);
    const upgraded = initializeRecoveryKeystore(created, OPERATOR, keystorePath);
    expect(upgraded.crypto.ciphertext).not.toBe(created.crypto.ciphertext);
    expect(health(upgraded, OPERATOR)).toEqual({ ok: true });
    expect(health(upgraded)).toEqual({ ok: false, reason: 'operator_passphrase_unreachable' });
  });

  it('a damaged keystore with an intact record is not healthy even with the right passphrase in reach', () => {
    const keystore = makeKeystore(OPERATOR);
    recordOperatorPassphraseKeystore(keystore, markerPath);
    const flipped = keystore.crypto.ciphertext[10] === 'a' ? 'b' : 'a';
    const damaged: AgentKeystore = {
      ...keystore,
      crypto: { ...keystore.crypto, ciphertext: keystore.crypto.ciphertext.slice(0, 10) + flipped + keystore.crypto.ciphertext.slice(11) },
    };
    expect(health(damaged, OPERATOR).ok).toBe(false);
  });

  it('once the at-rest secret opens the keystore the record is deleted, so losing that secret alarms', () => {
    const privateKey = randomBytes(32).toString('hex');
    recordOperatorPassphraseKeystore(makeKeystore(OPERATOR, privateKey), markerPath);
    const secret = randomBytes(32).toString('hex');
    const restored = makeKeystore(secret, privateKey); // the same wallet, restored under the at-rest secret
    writeFileSync(secretPath, secret, { mode: 0o600 });
    expect(health(restored)).toEqual({ ok: true });
    expect(existsSync(markerPath)).toBe(false);
    rmSync(secretPath);
    expect(health(restored)).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
    writeFileSync(secretPath, randomBytes(32).toString('hex'), { mode: 0o600 });
    expect(health(restored)).toEqual({ ok: false, reason: 'at_rest_secret_nondecrypting' });
  });

  it('a record that cannot be deleted is reported, and the at-rest verdict still stands', () => {
    const secret = randomBytes(32).toString('hex');
    const keystore = makeKeystore(secret);
    writeFileSync(secretPath, secret, { mode: 0o600 });
    mkdirSync(markerPath); // unlink refuses a directory
    expect(health(keystore)).toEqual({ ok: true });
    expect(logged.join('\n')).toMatch(/could not delete the outdated operator-passphrase record/);
  });

  it('a record for another wallet or address, a damaged record, or one others could write does not count', () => {
    const keystore = makeKeystore(OPERATOR);
    recordOperatorPassphraseKeystore(makeKeystore(OPERATOR), markerPath); // same wallet id, other address
    expect(health(keystore)).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
    writeFileSync(markerPath, JSON.stringify({ version: 1, wallet_id: 'wallet_aw_other', address: keystore.address.toLowerCase() }));
    expect(isOperatorPassphraseKeystore(keystore, markerPath)).toBe(false);
    writeFileSync(markerPath, '{not json');
    expect(isOperatorPassphraseKeystore(keystore, markerPath)).toBe(false);
    writeFileSync(markerPath, JSON.stringify({ version: 1, wallet_id: keystore.wallet_id }));
    expect(isOperatorPassphraseKeystore(keystore, markerPath)).toBe(false); // names no address or hash
    if (process.platform !== 'win32') {
      recordOperatorPassphraseKeystore(keystore, markerPath);
      expect(isOperatorPassphraseKeystore(keystore, markerPath)).toBe(true);
      chmodSync(markerPath, 0o666);
      expect(isOperatorPassphraseKeystore(keystore, markerPath)).toBe(false);
      const real = join(dir, 'elsewhere.json');
      recordOperatorPassphraseKeystore(keystore, real);
      rmSync(markerPath);
      symlinkSync(real, markerPath);
      expect(isOperatorPassphraseKeystore(keystore, markerPath)).toBe(false);
    }
  });

  it('a record written by SDK 1.20.3 counts only for the exact encrypted bytes it hashed', () => {
    const keystore = makeKeystore(OPERATOR);
    writeFileSync(markerPath, JSON.stringify({ version: 1, wallet_id: keystore.wallet_id, keystore_sha256: keystoreCiphertextDigest(keystore) }), { mode: 0o600 });
    expect(health(keystore)).toEqual({ ok: false, reason: 'operator_passphrase_unreachable' });
    expect(health(keystore, OPERATOR)).toEqual({ ok: true });
    // Stale: the keystore changed since the record was written.
    writeFileSync(markerPath, JSON.stringify({ version: 1, wallet_id: keystore.wallet_id, keystore_sha256: '0'.repeat(64) }), { mode: 0o600 });
    expect(health(keystore)).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
  });

  it('an older wallet with no record and no reachable passphrase is refused without claiming the secret is surely gone', () => {
    const keystore = makeKeystore(OPERATOR);
    const verdict = health(keystore);
    expect(verdict).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
    if (!verdict.ok) expect(describeAtRestSecretFailure(verdict.reason)).toMatch(/If the wallet was created under your own passphrase, set PROVIAN_KEYSTORE_PASSPHRASE/);
  });

  it('the record holds no secret: no passphrase and no key bytes', () => {
    const keystore = makeKeystore(OPERATOR);
    recordOperatorPassphraseKeystore(keystore, markerPath);
    const text = readFileSync(markerPath, 'utf8');
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(['address', 'version', 'wallet_id']);
    expect(text).not.toContain(OPERATOR);
    expect(text).not.toContain(keystore.crypto.ciphertext);
  });
});

describe('create-agent-wallet keeps the record in step with how the keystore is encrypted', () => {
  it('records an operator-passphrase keystore and tells the operator the observer needs the passphrase', () => {
    const keystore = makeKeystore(OPERATOR);
    const lines: string[] = [];
    expect(noteKeystorePassphraseSource(keystore, OPERATOR, { localSecret: null, markerPath, log: (l) => lines.push(l) })).toBe('operator_passphrase');
    expect(isOperatorPassphraseKeystore(keystore, markerPath)).toBe(true);
    expect(lines.join('\n')).toMatch(/PROVIAN_KEYSTORE_PASSPHRASE/);
  });

  it('a keystore under the at-rest secret drops an earlier record; a failed deletion is reported', () => {
    const secret = randomBytes(32).toString('hex');
    const keystore = makeKeystore(secret);
    recordOperatorPassphraseKeystore(makeKeystore(OPERATOR), markerPath);
    expect(noteKeystorePassphraseSource(keystore, secret, { localSecret: secret, markerPath, log: () => undefined })).toBe('at_rest_secret');
    expect(existsSync(markerPath)).toBe(false);
    mkdirSync(markerPath);
    const errors: string[] = [];
    noteKeystorePassphraseSource(keystore, secret, { localSecret: secret, markerPath, error: (l) => errors.push(l) });
    expect(errors.join('\n')).toMatch(/Could not delete the outdated operator-passphrase record/);
  });

  it('create-agent-wallet routes every durable keystore through that rule', () => {
    const src = readFileSync(resolve(__dirname, 'scripts', 'create-agent-wallet.ts'), 'utf8');
    expect(src).toMatch(/noteKeystorePassphraseSource\(keystore, passphrase, \{ localSecret: readLocalKeystoreSecret\(\) \}\)/);
    expect(src.match(/noteOperatorPassphrase\((existingKeystore|durableKeystore), passphrase\);/g)).toHaveLength(3);
  });
});
