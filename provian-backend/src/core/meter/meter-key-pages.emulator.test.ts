import { Firestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
import type * as Crypto from 'crypto';
import { randomUUID, createHash } from 'crypto';
import { privateFirestore, rawPrivateFirestore, decodePrivateRecord, privateStorageId, readPackedMeterKeyPages, withStreamedKeyPageBudgetForTests } from '../provenance/private-store';
import { buildMeterKeyPages, meterKeyPointer, METER_KEY_PAGES } from './meter-key-pages';
import type { MeterActKeyDoc } from './meter-act-key';
import { streamLiveActKeys } from './owner-reads';
import { buildActPages, meterActPageId, METER_BATCH_ACTS_COLLECTION } from './meter-act-pages';
jest.setTimeout(60_000);
const suite = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
suite('packed key pages preserve exact logical keys with atomic independent mutations', () => {
  let raw: Firestore, db: Firestore;
  const secret = process.env.RELAY_SIGNING_KEY, actor = 'public-page-actor';
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  beforeAll(async () => {
    process.env.RELAY_SIGNING_KEY = 'public-page-emulator-key';
    raw = new Firestore({ projectId: 'demo-packed-keys', databaseId: 'keys-' + randomUUID().slice(0, 8), ignoreUndefinedProperties: true });
    await raw.collection('private_retention_state_v1').doc('d554').set({ opaque_ids_ready: true, opaque_records_complete: true });
    db = privateFirestore(raw);
  });
  afterAll(async () => { await raw.terminate(); if (secret === undefined) delete process.env.RELAY_SIGNING_KEY; else process.env.RELAY_SIGNING_KEY = secret; });
  function key(tag: string, batch: string): MeterActKeyDoc {
    const id = 'pe_m_' + hash(tag).slice(0, 48);
    return { schema: 'provian.meter-act-key.v1', relay_pe_id: id, client_pe_id: 'client_' + tag, pe_hash: hash(tag), prev_hash: 'genesis', device_id: 'device',
      batch_hash: batch, actor_id: actor, timestamp: 1_800_000_000_000, action_type: 'coding_session', row: { peId: id, mint_status: 'eligible', record_points_atomic: '123456789', economic_snapshot: { immutable: hash(tag) } },
      legs: null, unit: 'window', held_reason: null, created_at_ms: 1_800_000_000_000, side: { statsBump: null, delegation: null, corroborateIncumbentPeId: null, outputDigestsIndexed: false, effect: null }, beneficiary_id: null, expire_at: null };
  }
  async function seed(tag: string) {
    const batch = hash(tag), keys = [key(tag + 'a', batch), key(tag + 'b', batch), key(tag + 'c', batch)], pages = buildMeterKeyPages(batch, actor, keys), writer = db.batch();
    for (const { id, page } of pages) {
      writer.create(db.collection(METER_KEY_PAGES).doc(id), page);
      for (const value of Object.values(page.keys)) writer.create(db.collection('meter_act_keys_v1').doc(value.relay_pe_id), meterKeyPointer(value, id));
    }
    await writer.commit(); return { keys, pages };
  }
  it('returns byte-identical full logical keys through point and query reads while physical rows are only locators', async () => {
    const { keys } = await seed('read');
    for (const value of keys) {
      expect((await db.collection('meter_act_keys_v1').doc(value.relay_pe_id).get()).data()).toEqual(value);
      const physical = await raw.collection('meter_act_keys_v1').doc(privateStorageId('meter_act_keys_v1', value.relay_pe_id)).get();
      const pointer = decodePrivateRecord('meter_act_keys_v1', physical.id, physical.data()!, db).data;
      expect(pointer.row).toBeUndefined(); expect(pointer.side).toBeUndefined(); expect(typeof pointer._meter_key_page).toBe('string');
    }
    const queried = await db.collection('meter_act_keys_v1').where('batch_hash', '==', keys[0].batch_hash).get();
    expect(queried.docs.map(d => d.data()).sort((a, b) => a.relay_pe_id.localeCompare(b.relay_pe_id))).toEqual([...keys].sort((a, b) => a.relay_pe_id.localeCompare(b.relay_pe_id)));
  });
  it('reads one page and no per-key locator at settlement; coalesces independent key patches without losing siblings', async () => {
    const { keys, pages } = await seed('mutate');
    const reads: string[] = [], original = raw.runTransaction.bind(raw);
    const spy = jest.spyOn(raw, 'runTransaction').mockImplementation(((work: any, options: any) => original(async tx => work(new Proxy(tx, { get(target, prop) {
      if (prop === 'get') return (ref: any) => { if (typeof ref.path === 'string') reads.push(ref.path); return tx.get(ref); };
      const value = Reflect.get(target, prop, target); return typeof value === 'function' ? value.bind(target) : value;
    } })), options)) as typeof raw.runTransaction);
    try {
      await db.runTransaction(async txn => {
        const values = await readPackedMeterKeyPages(db, txn, pages.map(p => p.id));
        for (const [id, value] of values) txn.update(value.ref, { 'row.mint_status': 'minted', 'row.settled_at': 99, expire_at: Timestamp.fromMillis(2_000_000_000_000) });
      });
    } finally { spy.mockRestore(); }
    expect(reads.filter(path => path.startsWith('meter_act_keys_v1/'))).toHaveLength(0);
    expect(reads.filter(path => path.startsWith(METER_KEY_PAGES + '/'))).toHaveLength(1);
    for (const value of keys) {
      const actual = (await db.collection('meter_act_keys_v1').doc(value.relay_pe_id).get()).data()!;
      expect(actual.row).toEqual({ ...value.row, mint_status: 'minted', settled_at: 99 });
      expect(actual.expire_at.toMillis()).toBe(2_000_000_000_000);
    }
    expect((await db.collection(METER_KEY_PAGES).doc(pages[0].id).get()).get('expire_at').toMillis()).toBe(2_000_000_000_000);
  });
  it('RED stale logical snapshot cannot overwrite a sibling mutation or commit its other writes', async () => {
    const { keys } = await seed('cas');
    const stale = await db.collection('meter_act_keys_v1').doc(keys[0].relay_pe_id).get();
    await db.collection('meter_act_keys_v1').doc(keys[1].relay_pe_id).update({ 'row.corroboration_status': 'corroborated' });
    const batch = db.batch(); batch.update(stale.ref, { 'row.mint_status': 'minted' }, { lastUpdateTime: stale.updateTime! }); batch.set(db.collection('test_marker').doc('must-not-commit'), { bad: true });
    await expect(batch.commit()).rejects.toMatchObject({ code: 9 });
    expect((await db.collection('test_marker').doc('must-not-commit').get()).exists).toBe(false);
    expect((await db.collection('meter_act_keys_v1').doc(keys[1].relay_pe_id).get()).get('row.corroboration_status')).toBe('corroborated');
    expect((await stale.ref.get()).get('row.mint_status')).toBe('eligible');
  });
  it('full replacement through a plain ref still updates its packed page and preserves its siblings', async () => {
    const { keys, pages } = await seed('replace'); const ref = db.collection('meter_act_keys_v1').doc(keys[0].relay_pe_id);
    await db.runTransaction(async tx => { const snap = await tx.get(ref); tx.set(ref, { ...snap.data(), held_reason: null, row: { ...snap.get('row'), promoted: true } }); });
    const page = (await db.collection(METER_KEY_PAGES).doc(pages[0].id).get()).data()!;
    expect(page.keys[keys[0].relay_pe_id].row.promoted).toBe(true); expect(page.keys[keys[1].relay_pe_id]).toEqual(keys[1]);
    const physical = await raw.collection('meter_act_keys_v1').doc(privateStorageId('meter_act_keys_v1', keys[0].relay_pe_id)).get();
    expect(decodePrivateRecord('meter_act_keys_v1', physical.id, physical.data()!, db).data.row).toBeUndefined();
  });
  it('RED mixed-version sibling snapshots cannot overwrite a newer corroboration in either mutation order', async () => {
    for (const reverse of [false, true]) {
      const { keys } = await seed('mixed-' + reverse), refs = keys.map(k => db.collection('meter_act_keys_v1').doc(k.relay_pe_id));
      const capture = async (index: number) => db.runTransaction(async tx => (await readPackedMeterKeyPages(db, tx, [keys[0].batch_hash + '~0'])).get(keys[index].relay_pe_id)!);
      const stale = await capture(1), staleAt = (await refs[1].get()).updateTime!; await refs[1].update({ 'row.corroboration_status': 'corroborated' }); const fresh = await capture(0), freshAt = (await refs[0].get()).updateTime!;
      const batch = db.batch(); for (const snap of reverse ? [stale, fresh] : [fresh, stale]) batch.update(snap.ref, { 'row.mint_status': 'minted' }, { lastUpdateTime: snap === stale ? staleAt : freshAt });
      batch.set(db.collection('test_marker').doc('mixed-' + reverse), { bad: true }); await expect(batch.commit()).rejects.toMatchObject({ code: 9 });
      expect((await refs[1].get()).get('row.corroboration_status')).toBe('corroborated'); expect((await db.collection('test_marker').doc('mixed-' + reverse).get()).exists).toBe(false);
    }
  });
  it('all-finite nonpaying pages receive the maximum member TTL immediately', async () => {
    const batch = hash('finite'), a = { ...key('finite-a', batch), expire_at: Timestamp.fromMillis(10) }, b = { ...key('finite-b', batch), expire_at: Timestamp.fromMillis(20) };
    const pages = buildMeterKeyPages(batch, actor, [a, b]); expect(pages[0].page.expire_at!.toMillis()).toBe(20);
    const indefinitelyHeld = buildMeterKeyPages(batch, actor, [a, key('finite-held', batch)]); expect(indefinitelyHeld[0].page.expire_at).toBeNull();
    const ref = db.collection(METER_KEY_PAGES).doc(pages[0].id); await ref.create(pages[0].page);
    const physical = await raw.collection(METER_KEY_PAGES).doc(privateStorageId(METER_KEY_PAGES, pages[0].id)).get();
    expect(physical.get('expire_at').toMillis()).toBe(20); await physical.ref.delete(); expect((await ref.get()).exists).toBe(false);
  });
  it('RED missing page refuses the logical key instead of fabricating an empty or record-only result', async () => {
    const { keys, pages } = await seed('missing');
    await raw.collection(METER_KEY_PAGES).doc(privateStorageId(METER_KEY_PAGES, pages[0].id)).delete();
    await expect(db.collection('meter_act_keys_v1').doc(keys[0].relay_pe_id).get()).rejects.toThrow('meter_key_page_missing');
  });
  // Firestore TTL deletes expired rows in no particular order: a page can go while the pointer
  // that names it (its own expiry also passed) is still there. Production hit this on a wallet
  // whose 31-day act keys reached their expiry; every accrual read then refused.
  async function seedOwned(tag: string, owner: string, expireAt: Timestamp | null) {
    const batch = hash(tag), keys = ['a', 'b'].map(s => ({ ...key(tag + s, batch), actor_id: owner, timestamp: 1_800_000_000_000 + s.charCodeAt(0), expire_at: expireAt }));
    const pages = buildMeterKeyPages(batch, owner, keys), writer = db.batch();
    for (const { id, page } of pages) {
      writer.create(db.collection(METER_KEY_PAGES).doc(id), page);
      for (const value of Object.values(page.keys)) writer.create(db.collection('meter_act_keys_v1').doc(value.relay_pe_id), meterKeyPointer(value, id));
    }
    await writer.commit(); return { keys, pages };
  }
  const dropPage = (id: string) => raw.collection(METER_KEY_PAGES).doc(privateStorageId(METER_KEY_PAGES, id)).delete();
  it('an expired pointer whose page TTL already removed reads absent in point, query, transaction and wallet-tail reads', async () => {
    const owner = 'ttl-owner-' + randomUUID();
    const gone = await seedOwned('ttl-gone', owner, Timestamp.fromMillis(Date.now() - 60_000));
    const live = await seedOwned('ttl-live', owner, Timestamp.fromMillis(Date.now() + 86_400_000));
    await dropPage(gone.pages[0].id);
    const ref = db.collection('meter_act_keys_v1').doc(gone.keys[0].relay_pe_id);
    const point = await ref.get(); expect(point.exists).toBe(false); expect(point.data()).toBeUndefined(); expect(point.id).toBe(gone.keys[0].relay_pe_id);
    expect((await db.collection('meter_act_keys_v1').where('actor_id', '==', owner).get()).docs.map(d => d.id).sort()).toEqual(live.keys.map(k => k.relay_pe_id).sort());
    expect((await db.runTransaction(tx => tx.get(ref))).exists).toBe(false);
    const seen: string[] = []; await streamLiveActKeys(db, 'actor_id', owner, 0, k => { seen.push(k.relay_pe_id); });
    expect(seen.sort()).toEqual(live.keys.map(k => k.relay_pe_id).sort()); // the live acts still count; only the expired ones are gone
  });
  it('an expired pointer whose page is gone can be read then overwritten, or deleted, like any absent key', async () => {
    const owner = 'ttl-write-' + randomUUID(), gone = await seedOwned('ttl-write', owner, Timestamp.fromMillis(Date.now() - 60_000));
    await dropPage(gone.pages[0].id);
    const [a, b] = gone.keys.map(k => db.collection('meter_act_keys_v1').doc(k.relay_pe_id));
    const fresh = { ...gone.keys[0], held_reason: 'rewritten', expire_at: null };
    await db.runTransaction(async tx => { expect((await tx.get(a)).exists).toBe(false); tx.set(a, fresh); });
    expect((await a.get()).data()).toEqual(fresh);
    await b.delete();
    expect((await raw.collection('meter_act_keys_v1').doc(privateStorageId('meter_act_keys_v1', gone.keys[1].relay_pe_id)).get()).exists).toBe(false);
  });
  it('RED a pointer still inside its retention whose page is gone refuses every read, the wallet tail included', async () => {
    const owner = 'ttl-red-' + randomUUID(), early = await seedOwned('ttl-early', owner, Timestamp.fromMillis(Date.now() + 3_600_000));
    await dropPage(early.pages[0].id);
    await expect(db.collection('meter_act_keys_v1').doc(early.keys[0].relay_pe_id).get()).rejects.toThrow('meter_key_page_missing');
    await expect(db.collection('meter_act_keys_v1').where('actor_id', '==', owner).get()).rejects.toThrow('meter_key_page_missing');
    await expect(streamLiveActKeys(db, 'actor_id', owner, 0, () => undefined)).rejects.toThrow('meter_key_page_missing');
  });
  it('the wallet tail reads single-lane acts on act pages through the private store, paged, by actor and by beneficiary', async () => {
    const owner = 'page-owner-' + randomUUID(), human = 'page-human-' + randomUUID();
    const keyed = await seedOwned('page-keyed', owner, null);
    const paged: string[] = [];
    for (let b = 0; b < 3; b += 1) { // three batches → three act pages; pageSize 1 walks them one by one
      const batch = hash('page-batch-' + owner + b);
      const acts = ['x', 'y'].map(s => ({ ...key('page-' + owner + b + s, batch), actor_id: owner, timestamp: 1_800_000_000_100 + b * 10 + s.charCodeAt(0), beneficiary_id: s === 'y' ? human : null }));
      for (const page of buildActPages({ batchHash: batch, actorId: owner, deviceId: 'device', keys: acts })) await db.collection(METER_BATCH_ACTS_COLLECTION).doc(meterActPageId(batch, page.page)).set(page);
      paged.push(...acts.map(a => a.relay_pe_id));
    }
    const seen: string[] = []; await streamLiveActKeys(db, 'actor_id', owner, 0, k => { seen.push(k.relay_pe_id); });
    expect(seen.sort()).toEqual([...keyed.keys.map(k => k.relay_pe_id), ...paged].sort());
    const asBeneficiary: string[] = []; await streamLiveActKeys(db, 'beneficiary_id', human, 0, k => { asBeneficiary.push(k.relay_pe_id); });
    expect(asBeneficiary).toHaveLength(3); // the 'y' act of each batch, and nothing else on those pages
    // A watermark inside batch 1's page (between its x and y acts): the page passes the page-level
    // max_ts filter, and its x act — already in the frozen sums — must still be left out.
    const after: string[] = []; await streamLiveActKeys(db, 'actor_id', owner, 1_800_000_000_100 + 10 + 'x'.charCodeAt(0), k => { after.push(k.relay_pe_id); });
    expect(after.sort()).toEqual([paged[3], paged[4], paged[5]].sort()); // batch 1's y, batch 2's x and y
  });
  // A key page holds every keyed act of its batch. The wallet tail once decrypted the whole page again
  // for each of its keys, and kept each copy, so an owner's tail cost (keys × page size): production
  // relays ran out of heap on the accrual read. One scan must decrypt each page once.
  function countKeyPageDecryptions(): { count: () => number; reset: () => void; restore: () => void } {
    let pageDecryptions = 0;
    // The core module object itself (what the private store calls through), not a namespace copy.
    const crypto = jest.requireActual<typeof Crypto>('crypto');
    const original = crypto.createDecipheriv;
    const spy = jest.spyOn(crypto, 'createDecipheriv').mockImplementation(((...args: Parameters<typeof Crypto.createDecipheriv>) => {
      const decipher = original(...args) as Crypto.DecipherGCM;
      const setAAD = decipher.setAAD.bind(decipher);
      decipher.setAAD = ((aad: Buffer, options?: { plaintextLength: number }) => {
        if (aad.toString('utf8') === 'provian-private-store:v1\0' + METER_KEY_PAGES) pageDecryptions += 1;
        return setAAD(aad, options);
      }) as typeof decipher.setAAD;
      return decipher;
    }) as typeof Crypto.createDecipheriv);
    return { count: () => pageDecryptions, reset: () => { pageDecryptions = 0; }, restore: () => spy.mockRestore() };
  }
  it('the wallet tail decrypts each key page once per scan, however many of its keys it reads', async () => {
    const owner = 'decode-once-' + randomUUID(), batch = hash('decode-once-batch-' + owner);
    const keys = Array.from({ length: 12 }, (_, i) => ({ ...key('decode-once-' + owner + i, batch), actor_id: owner, timestamp: 1_800_000_000_000 + i }));
    const pages = buildMeterKeyPages(batch, owner, keys), writer = db.batch();
    expect(pages).toHaveLength(1);
    for (const { id, page } of pages) {
      writer.create(db.collection(METER_KEY_PAGES).doc(id), page);
      for (const value of Object.values(page.keys)) writer.create(db.collection('meter_act_keys_v1').doc(value.relay_pe_id), meterKeyPointer(value, id));
    }
    await writer.commit();
    const decryptions = countKeyPageDecryptions();
    try {
      const seen: MeterActKeyDoc[] = [];
      await streamLiveActKeys(db, 'actor_id', owner, 0, k => { seen.push(k); });
      // Non-vacuous: every key came back whole, from the one page.
      expect(seen.map(k => k.relay_pe_id).sort()).toEqual(keys.map(k => k.relay_pe_id).sort());
      expect([...seen].sort((a, b) => a.relay_pe_id.localeCompare(b.relay_pe_id))).toEqual([...keys].sort((a, b) => a.relay_pe_id.localeCompare(b.relay_pe_id)));
      expect(decryptions.count()).toBe(1);
      // Each key is its own copy: changing one delivered key never reaches a sibling.
      seen[0].row!.mint_status = 'changed-by-caller';
      expect(seen.slice(1).every(k => k.row!.mint_status === 'eligible')).toBe(true);
      // RED control for the counter: separate reads of the same keys each decrypt the page, so a
      // per-key decryption in the scan would show here as 12, not 1.
      decryptions.reset();
      for (const value of keys) await db.collection('meter_act_keys_v1').doc(value.relay_pe_id).get();
      expect(decryptions.count()).toBe(keys.length);
    } finally { decryptions.restore(); }
  });
  // The streamed tail must not keep every page it opened either: an owner with a thousand pages would
  // hold them all. It keeps pages up to a stored-byte budget and re-reads a dropped page when a later
  // key needs it. At a zero budget only the current page stays open, so the scan decrypts once per
  // run of consecutive keys from the same page; without the trim it would decrypt once per page.
  it('the streamed tail keeps only its key-page budget open, re-reading a dropped page with the same result', async () => {
    const owner = 'page-budget-' + randomUUID(), batches = [0, 1, 2].map(b => hash('page-budget-batch-' + owner + b));
    const keys = batches.flatMap((batch, b) => Array.from({ length: 8 }, (_, i) => ({ ...key('page-budget-' + owner + b + '-' + i, batch), actor_id: owner, timestamp: 1_800_000_000_000 + b * 100 + i })));
    const writer = db.batch();
    for (const batch of batches) {
      const pages = buildMeterKeyPages(batch, owner, keys.filter(k => k.batch_hash === batch));
      expect(pages).toHaveLength(1);
      for (const { id, page } of pages) {
        writer.create(db.collection(METER_KEY_PAGES).doc(id), page);
        for (const value of Object.values(page.keys)) writer.create(db.collection('meter_act_keys_v1').doc(value.relay_pe_id), meterKeyPointer(value, id));
      }
    }
    await writer.commit();
    const sorted = (list: readonly MeterActKeyDoc[]) => [...list].sort((a, b) => a.relay_pe_id.localeCompare(b.relay_pe_id));
    const decryptions = countKeyPageDecryptions();
    try {
      const atDefault: MeterActKeyDoc[] = [];
      await streamLiveActKeys(db, 'actor_id', owner, 0, k => { atDefault.push(k); });
      expect(sorted(atDefault)).toEqual(sorted(keys));
      expect(decryptions.count()).toBe(batches.length); // the default budget holds all three pages
      decryptions.reset();
      const atZero: MeterActKeyDoc[] = [];
      await withStreamedKeyPageBudgetForTests(0, () => streamLiveActKeys(db, 'actor_id', owner, 0, k => { atZero.push(k); }));
      expect(sorted(atZero)).toEqual(sorted(keys)); // dropping and re-reading pages changes nothing delivered
      const runs = atZero.filter((k, i) => i === 0 || atZero[i - 1].batch_hash !== k.batch_hash).length;
      // Non-vacuous: the stream came back to a page it had left (keys stream in storage order, not by
      // batch), so a scan that never drops a page would decrypt fewer times than this.
      expect(runs).toBeGreaterThan(batches.length);
      expect(decryptions.count()).toBe(runs);
    } finally { decryptions.restore(); }
  });
  it('converter-generated transforms and native references retain their original Firestore semantics', async () => {
    const ref = db.collection('meter_act_keys_v1').doc('plain-transform'); await ref.set({ count: 10 });
    await ref.withConverter({ toFirestore: () => ({ count: FieldValue.increment(1) }), fromFirestore: snap => snap.data() }).set({});
    expect((await ref.get()).get('count')).toBe(11); // RED against the earlier pre-converter fast-set defect
    const pointer = rawPrivateFirestore(db).collection('test_marker').doc('native-ref');
    await ref.set({ pointer });
    expect((await ref.get()).get('pointer').path).toBe(pointer.path); // RED against recursive native-object traversal
  });
});
