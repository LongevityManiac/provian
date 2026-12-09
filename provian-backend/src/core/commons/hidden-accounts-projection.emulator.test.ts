import { randomUUID } from 'node:crypto';
import { Firestore } from 'firebase-admin/firestore';
import { privateFirestore } from '../provenance/private-store';
import { invalidateHiddenAccountMembership, observeHiddenAccountVisibility, publishHiddenAccountMembership, readHiddenAccountMembership } from './hidden-accounts-projection';

const suite = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') ? describe : describe.skip;

suite('public visibility membership', () => {
  const priorKey = process.env.RELAY_SIGNING_KEY;
  beforeEach(() => { process.env.RELAY_SIGNING_KEY = 'visibility-emulator-metadata-key'; });
  afterEach(() => {
    if (priorKey === undefined) delete process.env.RELAY_SIGNING_KEY;
    else process.env.RELAY_SIGNING_KEY = priorKey;
  });

  it('only resolves the requested hidden accounts and fences a pre-moderation snapshot', async () => {
    const raw = new Firestore({ projectId: 'demo-cost-cut', databaseId: `visibility-${randomUUID().slice(0, 8)}` });
    try {
      const db = privateFirestore(raw);
      const captured = Date.now() - 1_000;
      const hidden = { ids: new Set(['hidden-a', 'hidden-b', ...Array.from({ length: 120 }, (_, i) => `hidden-${i}`)]) };
      await expect(readHiddenAccountMembership(db, ['hidden-a'])).rejects.toThrow('public_visibility_unavailable');
      const earlier = await observeHiddenAccountVisibility(db);
      await publishHiddenAccountMembership(db, hidden, captured);
      expect(await readHiddenAccountMembership(db, ['public-a', 'hidden-a', 'hidden-a'])).toEqual({ ids: new Set(['hidden-a']) });
      const head = raw.collection('public_visibility_membership_v1').doc('current');
      const previous = (await head.get()).data()!;
      const batch = db.batch();
      invalidateHiddenAccountMembership(db, batch);
      await batch.commit();
      // Old workers replace the head, but they cannot overwrite the independent fence.
      await head.set(previous);
      await publishHiddenAccountMembership(db, { ids: new Set() }, Date.now() + 1_000, earlier);
      expect((await head.get()).get('generation')).toBe(previous.generation);
      await expect(readHiddenAccountMembership(db, ['hidden-a'])).rejects.toThrow('public_visibility_unavailable');
      const current = await observeHiddenAccountVisibility(db);
      hidden.ids.add('previously-public');
      await publishHiddenAccountMembership(db, hidden, Date.now() + 1_000, current);
      expect(await readHiddenAccountMembership(db, ['hidden-b', 'previously-public'])).toEqual({ ids: new Set(['hidden-b', 'previously-public']) });
    } finally {
      await raw.terminate();
    }
  });
});
