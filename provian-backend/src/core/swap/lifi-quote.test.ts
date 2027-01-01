import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { Timestamp } from 'firebase-admin/firestore';
import { encodePrivateRecord, isPrivateCollection } from '../provenance/private-store';

it('only the checked quote module names the upstream host', () => {
  const root = resolve(__dirname, '../..');
  const host = ['li', 'quest'].join('.');
  const namesHost = (source: string) => source.toLowerCase().includes(host);
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  const matches = files.map(entry => resolve(entry.parentPath, entry.name))
    .filter(file => namesHost(readFileSync(file, 'utf8')));
  expect(files.length).toBeGreaterThan(500);
  expect(matches).toEqual([resolve(__dirname, 'lifi-quote.ts')]);
  expect(namesHost(`fetch("https://${host}/other")`)).toBe(true);
});

it('encrypts the record without lookup keys and exposes only expiry to Firestore TTL', () => {
  const collection = 'lifi_requests_v1';
  const config = JSON.parse(readFileSync(resolve(__dirname, '../../../firestore.indexes.json'), 'utf8'));
  expect(config.fieldOverrides).toContainEqual({ collectionGroup: collection, fieldPath: 'expire_at', ttl: true, indexes: [] });
  expect(isPrivateCollection(collection)).toBe(true);
  const row = { ip: '192.0.2.12', requested_at_ms: 123456, expire_at: Timestamp.fromMillis(2592123456) };
  const stored = encodePrivateRecord(collection, 'random', row);
  expect(stored).toEqual({ _provian_store: 1, body: expect.objectContaining({ ciphertext: expect.any(Buffer) }),
    _provian_lookup: {}, expire_at: row.expire_at });
  expect(JSON.stringify(stored)).not.toContain(row.ip);
  expect(JSON.stringify(row)).toContain(row.ip);
});
