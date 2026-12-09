import type { Firestore } from 'firebase-admin/firestore';
import { publishMessageKey } from '../commons/message-keys';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { checkMailboxCloudReceipt, makeMailboxCloudCopy } from './mailbox-cloud-copy';
import { fromB64u, openWithKey, toB64u, x25519PublicOf } from './sealed-box';

it('seals only the delivery copy to its owner and binds cloud ACKs to the exact offered IDs', async () => {
  const original = process.env.RELAY_SIGNING_KEY;
  process.env.RELAY_SIGNING_KEY = 'mailbox cloud test fixture';
  try {
    const db = createFakeFirestore() as unknown as Firestore;
    const secret = Buffer.alloc(32, 42);
    await publishMessageKey(db, { id: 'user_a', kind: 'human' }, toB64u(x25519PublicOf(secret)));
    const items = [{ id: 'page.0', pe_id: 'original-id', to: 'human:user_a', box: 'unopened-sealed-PE',
      from_device: 'relay:user_a', from_actor: 'user_a', batch_hash: 'batch_fixture', created_at_ms: 100 }];
    const copy = await makeMailboxCloudCopy(db, 'user_a', 'phone_a', items);
    expect(copy).not.toBeNull();
    expect(JSON.parse(openWithKey(secret, fromB64u(copy!.payload)).toString('utf8'))).toEqual({ items });
    expect(() => openWithKey(Buffer.alloc(32, 24), fromB64u(copy!.payload))).toThrow();
    expect(checkMailboxCloudReceipt('user_a', 'phone_a', copy!.name, copy!.receipt, copy!.ids)).toBe(true);
    expect(checkMailboxCloudReceipt('user_a', 'phone_a', copy!.name, copy!.receipt, ['page.1'])).toBe(false);
    expect(checkMailboxCloudReceipt('user_a', 'phone_b', copy!.name, copy!.receipt, copy!.ids)).toBe(false);
    expect(checkMailboxCloudReceipt('user_b', 'phone_a', copy!.name, copy!.receipt, copy!.ids)).toBe(false);
  } finally {
    if (original === undefined) delete process.env.RELAY_SIGNING_KEY;
    else process.env.RELAY_SIGNING_KEY = original;
  }
});
