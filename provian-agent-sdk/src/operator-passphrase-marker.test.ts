/**
 * A wallet made with the operator's own passphrase, checked with real keystores, real scrypt and
 * real files. The rule: the operator holds the passphrase, so nothing was lost and the observer earns
 * without it; the record that says so never outlives that passphrase, so a machine whose at-rest
 * secret is actually lost still refuses to earn and alarms.
 *
 * RED controls, recorded by hand 2026-12-06: against SDK 1.20.5's health check (a record never
 * healthy) "a record names this wallet" and "stays healthy after the Recourse setup re-encrypts it"
 * fail; with saveKeystore's settleRecordAfterKeystoreSave call removed, "saving the keystore under the
 * at-rest secret drops the record" fails (the record survives and the lost secret reads healthy); with
 * carryOperatorPassphraseRecord's no-record guard removed, "never creates a record" fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { encryptKeystore, initializeRecoveryKeystore, saveKeystore, type AgentKeystore } from './keystore';
import { deriveAddressFromPrivateKey } from './wallet';
import { checkAtRestSecretHealth, describeAtRestSecretFailure } from './at-rest-secret-health';
import {
  carryOperatorPassphraseRecord,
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
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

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
  it('a record names this wallet: it earns with no passphrase in reach; RED: no record alarms', () => {
    const keystore = makeKeystore(OPERATOR);
    expect(health(keystore)).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
    recordOperatorPassphraseKeystore(keystore, markerPath);
    expect(health(keystore)).toEqual({ ok: true });
    // A wrong passphrase in the environment changes nothing; the right one is healthy too.
    expect(health(keystore, 'a-wrong-passphrase')).toEqual({ ok: true });
    expect(health(keystore, OPERATOR)).toEqual({ ok: true });
    expect(existsSync(markerPath)).toBe(true);
  });

  it('stays healthy after the Recourse setup re-encrypts it, with no passphrase in reach', () => {
    const created = makeKeystore(OPERATOR);
    saveKeystore(created, keystorePath);
    recordOperatorPassphraseKeystore(created, markerPath);
    const upgraded = initializeRecoveryKeystore(created, OPERATOR, keystorePath);
    expect(upgraded.crypto.ciphertext).not.toBe(created.crypto.ciphertext);
    expect(existsSync(markerPath)).toBe(true);
    expect(health(upgraded)).toEqual({ ok: true });
  });

  it('a stale at-rest secret file beside it does not drop the record: that secret does not open this key', () => {
    const keystore = makeKeystore(OPERATOR);
    writeFileSync(secretPath, randomBytes(32).toString('hex'), { mode: 0o600 });
    recordOperatorPassphraseKeystore(keystore, markerPath);
    expect(health(keystore)).toEqual({ ok: true });
    expect(existsSync(markerPath)).toBe(true);
  });

  it('saving the keystore under the at-rest secret drops the record, so a lost secret still alarms', () => {
    const privateKey = randomBytes(32).toString('hex');
    saveKeystore(makeKeystore(OPERATOR, privateKey), keystorePath);
    recordOperatorPassphraseKeystore(makeKeystore(OPERATOR, privateKey), markerPath);
    const secret = randomBytes(32).toString('hex');
    writeFileSync(secretPath, secret, { mode: 0o600 });
    saveKeystore(makeKeystore(secret, privateKey), keystorePath); // restored or rotated under the at-rest secret
    expect(existsSync(markerPath)).toBe(false); // dropped by the save itself, before any observer start
    const restored = makeKeystore(secret, privateKey);
    rmSync(secretPath);
    expect(health(restored)).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
    writeFileSync(secretPath, randomBytes(32).toString('hex'), { mode: 0o600 });
    expect(health(restored)).toEqual({ ok: false, reason: 'at_rest_secret_nondecrypting' });
  });

  it('the observer start-up check drops a record the at-rest secret makes outdated', () => {
    const secret = randomBytes(32).toString('hex');
    const keystore = makeKeystore(secret);
    writeFileSync(keystorePath, JSON.stringify(keystore), { mode: 0o600 }); // written by an older SDK, no save hook
    writeFileSync(secretPath, secret, { mode: 0o600 });
    recordOperatorPassphraseKeystore(keystore, markerPath);
    expect(checkAtRestSecretHealth({ keystorePath, secretPath, markerPath, envPassphrase: () => null, log: (l) => logged.push(l) })).toEqual({ ok: true });
    expect(existsSync(markerPath)).toBe(false);
    rmSync(secretPath);
    expect(checkAtRestSecretHealth({ keystorePath, secretPath, markerPath, envPassphrase: () => null })).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
  });

  it('a record that cannot be deleted is reported, by the save and by the observer', () => {
    const secret = randomBytes(32).toString('hex');
    const keystore = makeKeystore(secret);
    writeFileSync(secretPath, secret, { mode: 0o600 });
    mkdirSync(markerPath); // unlink refuses a directory
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(health(keystore)).toEqual({ ok: true });
    expect(errors.mock.calls.flat().join('\n')).toMatch(/could not be deleted.*a lost at-rest secret would not raise the recovery alarm/s);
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
      expect(health(keystore)).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
      const real = join(dir, 'elsewhere.json');
      recordOperatorPassphraseKeystore(keystore, real);
      rmSync(markerPath);
      symlinkSync(real, markerPath);
      expect(isOperatorPassphraseKeystore(keystore, markerPath)).toBe(false);
    }
  });

  it('a record written by SDK 1.20.3 still counts for its wallet after the Recourse re-encryption', () => {
    const created = makeKeystore(OPERATOR);
    writeFileSync(markerPath, JSON.stringify({ version: 1, wallet_id: created.wallet_id, keystore_sha256: keystoreCiphertextDigest(created) }), { mode: 0o600 });
    saveKeystore(created, keystorePath);
    const upgraded = initializeRecoveryKeystore(created, OPERATOR, keystorePath);
    expect(keystoreCiphertextDigest(upgraded)).not.toBe(keystoreCiphertextDigest(created));
    expect(health(upgraded)).toEqual({ ok: true });
    // A malformed hash is not a 1.20.3 record.
    writeFileSync(markerPath, JSON.stringify({ version: 1, wallet_id: created.wallet_id, keystore_sha256: 'x' }), { mode: 0o600 });
    expect(health(upgraded)).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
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

describe('a Recourse recovery replaces the key for the same wallet under the same passphrase', () => {
  it('carries a record that named the old key to the new key', () => {
    const old = makeKeystore(OPERATOR);
    const next = makeKeystore(OPERATOR);
    recordOperatorPassphraseKeystore(old, markerPath);
    carryOperatorPassphraseRecord(old, next, keystorePath);
    expect(isOperatorPassphraseKeystore(next, markerPath)).toBe(true);
    expect(health(next)).toEqual({ ok: true });
  });

  it('never creates a record: a wallet under the at-rest secret with no record still alarms when that secret is lost', () => {
    const secret = randomBytes(32).toString('hex');
    const old = makeKeystore(secret);
    const next = makeKeystore(secret);
    carryOperatorPassphraseRecord(old, next, keystorePath);
    expect(existsSync(markerPath)).toBe(false);
    expect(health(next)).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
  });

  it('leaves a record for another wallet alone, and a key for another wallet gets nothing', () => {
    const old = makeKeystore(OPERATOR);
    const other: AgentKeystore = { ...makeKeystore(OPERATOR), wallet_id: 'wallet_aw_other' };
    recordOperatorPassphraseKeystore(old, markerPath);
    carryOperatorPassphraseRecord(old, other, keystorePath);
    expect(isOperatorPassphraseKeystore(old, markerPath)).toBe(true);
    expect(isOperatorPassphraseKeystore(other, markerPath)).toBe(false);
  });
});

describe('create-agent-wallet keeps the record in step with how the keystore is encrypted', () => {
  it('records an operator-passphrase keystore and tells the operator the observer earns without it', () => {
    const keystore = makeKeystore(OPERATOR);
    const lines: string[] = [];
    expect(noteKeystorePassphraseSource(keystore, OPERATOR, { localSecret: null, markerPath, log: (l) => lines.push(l) })).toBe('operator_passphrase');
    expect(isOperatorPassphraseKeystore(keystore, markerPath)).toBe(true);
    expect(lines.join('\n')).toMatch(/The observer earns without it/);
    expect(lines.join('\n')).not.toMatch(/PROVIAN_KEYSTORE_PASSPHRASE/);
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
