import type { Firestore } from 'firebase-admin/firestore';
import { deviceProgress, lastStandardSettlement } from './wallet-progress';

const payee = '0x' + 'a'.repeat(40);
const tip = { actor_id: 'owner', device_id: 'dev', witnessed_acts: 12345, accepted_at_ms: 400, receipt: 'private' };
function client(value: unknown): Firestore {
  return { collection: (name: string) => ({ doc: () => ({
    get: async () => ({ data: () => name === 'users' ? { wallet_address: payee } : value }),
  }) }) } as unknown as Firestore;
}
it('returns only the matching meter tip and distinguishes true zero from absent coverage', async () => {
  expect(await deviceProgress(client(tip), 'dev', 'owner')).toEqual({ witnessed_acts: 12345, last_batch_at_ms: 400 });
  for (const count of [0, undefined, -1]) {
    expect((await deviceProgress(client({ ...tip, witnessed_acts: count }), 'dev', 'owner')).witnessed_acts)
      .toBe(count === 0 ? 0 : null);
  }
  for (const row of [undefined, { ...tip, actor_id: 'other' }, { ...tip, device_id: 'other' }]) {
    expect(await deviceProgress(client(row), 'dev', 'owner')).toEqual({ witnessed_acts: null, last_batch_at_ms: null });
  }
});
it('shows a past standard settlement only for the bound wallet', async () => {
  expect(await lastStandardSettlement(client({payee, last_settled_at_ms: 42}), 'owner')).toBe(42);
  for (const row of [undefined, {payee: 'other', last_settled_at_ms: 42}, {payee, last_settled_at_ms: Date.now()+5000}]) {
    expect(await lastStandardSettlement(client(row), 'owner')).toBeNull();
  }
});
