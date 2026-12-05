/**
 * A wallet made with the operator's own passphrase. create-agent-wallet with
 * PROVIAN_KEYSTORE_PASSPHRASE writes no at-rest secret, and the observer used to read that as a
 * lost key: it refused to earn and raised a recovery alarm. The operator-passphrase record and the
 * passphrase in the environment now both count, and a lost at-rest secret still alarms.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { encryptKeystore, initializeRecoveryKeystore, saveKeystore, type AgentKeystore } from './keystore';
import { deriveAddressFromPrivateKey } from './wallet';
import { checkAtRestSecretHealth } from './at-rest-secret-health';
import {
  forgetOperatorPassphraseKeystore,
  isOperatorPassphraseKeystore,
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
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'operator-passphrase-'));
  markerPath = join(dir, 'agent-keystore.passphrase-held.json');
  secretPath = join(dir, 'agent-keystore.secret');
  keystorePath = join(dir, 'agent-keystore.json');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function health(keystore: AgentKeystore, opts: { env?: string | null; matcher?: (ks: AgentKeystore) => boolean } = {}) {
  return checkAtRestSecretHealth({
    loadKeystore: () => keystore,
    secretPath,
    envPassphrase: () => opts.env ?? null,
    isOperatorPassphraseKeystore: opts.matcher ?? ((ks) => isOperatorPassphraseKeystore(ks, markerPath)),
    forgetOperatorPassphraseKeystore: () => forgetOperatorPassphraseKeystore(markerPath),
  });
}

/** The check before any record existed: only the at-rest secret could open the keystore. */
const noRecord = () => false;

/** SDK 1.20.3's first matcher: tied to the encrypted bytes, so any re-encryption broke it. */
function ciphertextTiedMatcher(recordedFor: AgentKeystore) {
  const digest = (ks: AgentKeystore) => createHash('sha256').update([ks.crypto.ciphertext, ks.crypto.iv, ks.crypto.tag].join('\n')).digest('hex');
  const recorded = digest(recordedFor);
  return (ks: AgentKeystore) => ks.wallet_id === recordedFor.wallet_id && digest(ks) === recorded;
}

describe('a wallet encrypted under the operator passphrase', () => {
  it('is healthy once recorded; RED: with no record it is refused as a lost secret', () => {
    const keystore = makeKeystore(OPERATOR);
    recordOperatorPassphraseKeystore(keystore, markerPath);
    expect(health(keystore)).toEqual({ ok: true });
    expect(health(keystore, { matcher: noRecord })).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
  });

  it('stays healthy after the Recourse setup re-encrypts it under the same passphrase; RED: a record tied to the encrypted bytes did not', () => {
    const created = makeKeystore(OPERATOR);
    saveKeystore(created, keystorePath);
    recordOperatorPassphraseKeystore(created, markerPath);
    const upgraded = initializeRecoveryKeystore(created, OPERATOR, keystorePath);
    expect(upgraded.crypto.ciphertext).not.toBe(created.crypto.ciphertext);
    expect(health(upgraded)).toEqual({ ok: true });
    expect(health(upgraded, { matcher: ciphertextTiedMatcher(created) })).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
  });

  it('is healthy when PROVIAN_KEYSTORE_PASSPHRASE opens it, record or not; a wrong one proves nothing', () => {
    const keystore = makeKeystore(OPERATOR);
    expect(health(keystore, { env: OPERATOR })).toEqual({ ok: true });
    expect(health(keystore, { env: 'a-wrong-passphrase' })).toEqual({ ok: false, reason: 'at_rest_secret_missing' });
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

  it('a record for another wallet or address, or a damaged record, does not count', () => {
    const keystore = makeKeystore(OPERATOR);
    recordOperatorPassphraseKeystore(makeKeystore(OPERATOR), markerPath); // same wallet id, other address
    expect(health(keystore).ok).toBe(false);
    writeFileSync(markerPath, JSON.stringify({ version: 1, wallet_id: 'wallet_aw_other', address: keystore.address.toLowerCase() }));
    expect(health(keystore).ok).toBe(false);
    writeFileSync(markerPath, '{not json');
    expect(health(keystore).ok).toBe(false);
  });

  it('a record written by SDK 1.20.3 (wallet id and a hash, no address) still counts', () => {
    const keystore = makeKeystore(OPERATOR);
    writeFileSync(markerPath, JSON.stringify({ version: 1, wallet_id: keystore.wallet_id, keystore_sha256: '0'.repeat(64) }));
    expect(health(keystore)).toEqual({ ok: true });
  });

  it('the record holds no secret: no passphrase and no key bytes', () => {
    const keystore = makeKeystore(OPERATOR);
    recordOperatorPassphraseKeystore(keystore, markerPath);
    const text = readFileSync(markerPath, 'utf8');
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(['address', 'version', 'wallet_id']);
    expect(text).not.toContain(OPERATOR);
    expect(text).not.toContain(keystore.crypto.ciphertext);
  });

  it('create-agent-wallet records the passphrase wallet after it is durable, and on every recovery path', () => {
    const src = readFileSync(resolve(__dirname, 'scripts', 'create-agent-wallet.ts'), 'utf8');
    expect(src).toMatch(/if \(readLocalKeystoreSecret\(\) === passphrase\) return;\s*try \{\s*recordOperatorPassphraseKeystore\(keystore\);/);
    expect(src.match(/noteOperatorPassphrase\((existingKeystore|durableKeystore), passphrase\);/g)).toHaveLength(3);
  });
});
