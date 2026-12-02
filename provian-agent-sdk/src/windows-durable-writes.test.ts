/**
 * On Windows, every durable write Provian makes on a user's machine succeeds: the real functions,
 * on a real Windows filesystem. The control shows Windows refusing the flush these writes used to
 * make (a directory, or a read-only handle), so a pass here means the writes avoid it.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { atomicReplacePrivateFile } from './durable-private-file';
import { durableDirectory } from './durable-directory';
import { encryptKeystore, saveKeystore } from './keystore';
import { generateAgentKeyPair } from './wallet';
import { fileNonceStore } from './nonce-file-store';
import { loadOrCreatePendingDeviceRegistration } from './scripts/pending-device-registration';
import { FsPeStore } from './meter/pe-store';
import { anchoredStore } from './meter/anchored-store.test-support';

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `provian-win-${name}-`));

describe.runIf(process.platform === 'win32')('Windows: durable writes on a user\'s machine', () => {
  it('control: Windows refuses to flush a directory, and a read-only handle', () => {
    const dir = tmp('control');
    const file = path.join(dir, 'f');
    fs.writeFileSync(file, 'x');
    let dirRefused = false;
    try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { dirRefused = true; }
    let readOnlyRefused = false;
    try { const fd = fs.openSync(file, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { readOnlyRefused = true; }
    expect([dirRefused, readOnlyRefused]).toEqual([true, true]);
  });

  it('private state files (PE store head, credentials, journals) are replaced durably', () => {
    const file = path.join(tmp('replace'), 'state.json');
    atomicReplacePrivateFile(file, '{"a":1}');
    atomicReplacePrivateFile(file, '{"a":2}');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"a":2}');
  });

  it('a new private directory chain is made durable', () => {
    const dir = path.join(tmp('dirs'), 'a', 'b');
    durableDirectory(dir);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });

  it('the agent keystore is saved', () => {
    const file = path.join(tmp('keystore'), 'agent-keystore.json');
    saveKeystore(encryptKeystore({ ...generateAgentKeyPair(), walletId: 'wallet_aw_windows', passphrase: 'windows-proof-passphrase', recoverySecret: '11'.repeat(32), kdfParams: { N: 1024, r: 8, p: 1, dklen: 32 } }), file);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).walletId ?? 'saved').toBeTruthy();
  });

  it('the signer nonce journal commits a revision', async () => {
    const store = fileNonceStore(tmp('nonces'));
    const key = `8453_0x${'a'.repeat(40)}`;
    // Three revisions: a commit, a successor, and the compaction of the first.
    for (let i = 0; i < 3; i++) await store.transact(key, (current) => ({ version: 1, next: (current?.next ?? 0) + 1, leaseUntil: 0, attempts: [], owner: null }));
    expect((await store.transact(key, (current) => current!)).next).toBe(3);
  });

  it('a pending device registration is written', () => {
    const file = path.join(tmp('pending'), 'pending-device-registration.json');
    const pending = loadOrCreatePendingDeviceRegistration({
      relay_url: 'https://relay.example', authorization_sha256: 'a'.repeat(64), owner_type: 'human', device_name: 'windows-proof',
      platform: 'win32', attestation_capability: 'software', hardware_signing_required: false, signing_method: 'bearer',
      signing_public_key: null, signing_key_alias: null,
    }, file);
    expect(fs.existsSync(file)).toBe(true);
    expect(pending.device_key).toMatch(/^pdk_/);
  });

  it('the PE store appends to its chain on disk', async () => {
    const root = tmp('pe-store');
    const { pes } = await anchoredStore({ makeStore: (id) => new FsPeStore(id, root), batched: false });
    expect(pes.length).toBe(2);
    expect(fs.readdirSync(root).length).toBeGreaterThan(0);
  });
});
