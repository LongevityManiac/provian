import { randomUUID } from 'node:crypto';
import { Firestore } from 'firebase-admin/firestore';
import express from 'express';
import request from 'supertest';
import { GITHUB_WALLET_LINKS_COLLECTION } from '../agent-attribution/author-mappings';
import { METER_HELD_ACTS_COLLECTION } from '../meter/meter-store';
import { privateFirestore } from '../provenance/private-store';
import { PRIVATE_RETENTION_STATE_COLLECTION, PRIVATE_RETENTION_STATE_DOC } from '../provenance/private-retention';
import { createAccountDeletionRouter } from '../../routes/account-deletion';
import { pendingApprovalRef } from '../commons/agent-delivery';
import { drainAccountDeletion } from './account-deletion-worker';
import {
  ACCOUNT_DELETION_FENCE, ACCOUNT_DELETION_JOBS, beginAccountDeletion,
  prepareAccountDeletionReceipt, readAccountDeletionState,
} from './account-deletion-state';

const suite = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') ? describe : describe.skip;

suite('account deletion receipt', () => {
  it('commits the fence once and cannot use an old receipt against a recreated account', async () => {
    const oldKey = process.env.RELAY_SIGNING_KEY;
    process.env.RELAY_SIGNING_KEY = 'public-local-account-deletion-proof-key';
    const db = new Firestore({ projectId: 'demo-cost-cut', databaseId: `delete-${randomUUID().slice(0, 8)}` });
    const user = db.collection('users').doc('example');
    const auth = db.collection('auth_secrets').doc(user.id);
    try {
      await user.create({ created_at: 1000 });
      await auth.create({ secret: 'local-fixture' });
      const receipt = (await prepareAccountDeletionReceipt(db, user.id))!;
      const forgeries = [receipt.slice(0, -1), `${receipt.slice(0, -1)}${receipt.endsWith('0') ? '1' : '0'}`];
      for (const forged of forgeries) expect(await readAccountDeletionState(db, forged)).toBeNull();
      expect(await readAccountDeletionState(db, receipt)).toBeNull();
      expect(await Promise.all(Array.from({ length: 3 }, () => beginAccountDeletion(db, user.id, receipt))))
        .toEqual(['pending', 'pending', 'pending']);
      expect((await user.get()).get(ACCOUNT_DELETION_FENCE)).toBe(true);
      expect((await auth.get()).get(ACCOUNT_DELETION_FENCE)).toBe(true);
      const jobs = await db.collection(ACCOUNT_DELETION_JOBS).get();
      expect(jobs.size).toBe(1);
      expect(jobs.docs[0].get('subject.body.ciphertext')).toBeInstanceOf(Buffer);
      await Promise.all([jobs.docs[0].ref.set({ state: 'deleted' }), user.delete(), auth.delete()]);
      expect(await readAccountDeletionState(db, receipt)).toBe('deleted');

      await user.create({ created_at: 1000 });
      await auth.create({ secret: 'new-local-fixture' });
      const nextReceipt = (await prepareAccountDeletionReceipt(db, user.id))!;
      expect(nextReceipt).not.toBe(receipt);
      expect(await beginAccountDeletion(db, user.id, receipt)).toBeNull();
      expect((await user.get()).get(ACCOUNT_DELETION_FENCE)).toBeUndefined();
      expect(await beginAccountDeletion(db, user.id, nextReceipt)).toBe('pending');
    } finally {
      await db.terminate();
      if (oldKey === undefined) delete process.env.RELAY_SIGNING_KEY;
      else process.env.RELAY_SIGNING_KEY = oldKey;
    }
  });

  it('requires a new client, resumes encrypted pages, and preserves earnings and other accounts', async () => {
    const oldKey = process.env.RELAY_SIGNING_KEY;
    process.env.RELAY_SIGNING_KEY = 'public-local-account-deletion-worker-key';
    const raw = new Firestore({ projectId: 'demo-cost-cut', databaseId: `erase-${randomUUID().slice(0, 8)}` });
    const db = privateFirestore(raw);
    const id = 'user_delete_me';
    const linkedWallet = 'wallet_owned';
    try {
      await raw.collection(PRIVATE_RETENTION_STATE_COLLECTION).doc(PRIVATE_RETENTION_STATE_DOC).set({
        opaque_ids_ready: true, opaque_records_complete: true, github_wallet_links_opaque: true,
      });
      const user = db.collection('users').doc(id);
      const auth = db.collection('auth_secrets').doc(id);
      const links = db.collection(GITHUB_WALLET_LINKS_COLLECTION);
      const unpaid = db.collection(METER_HELD_ACTS_COLLECTION).doc('unpaid');
      const approvals = db.collection('human_approval_requests_v1');
      const ownedApproval = approvals.doc('owned-approval');
      const otherApproval = approvals.doc('other-approval');
      const ownedDelivery = pendingApprovalRef(db, 'wallet_aw_agent', ownedApproval.id);
      const otherDelivery = pendingApprovalRef(db, 'wallet_aw_agent', otherApproval.id);
      await Promise.all([
        user.create({ created_at: 1000 }), auth.create({ secret: 'local-secret' }),
        db.collection('wallets').doc(linkedWallet).set({ user_id: id, type: 'human', address: `0x${'a'.repeat(40)}` }),
        unpaid.set({ actor_id: id, key: { row: { mint_status: 'eligible' } } }),
        links.doc('other').set({ wallet_id: 'wallet_other', provider_user_id: 'other-fixture' }),
        ownedApproval.set({ human_user_id: id, agent_wallet_id: 'wallet_aw_agent' }),
        otherApproval.set({ human_user_id: 'other-person', agent_wallet_id: 'wallet_aw_agent' }),
        ownedDelivery.set({ test: true }), otherDelivery.set({ test: true }),
        ...Array.from({ length: 27 }, (_, n) => links.doc(`owned-${n}`).set({ wallet_id: linkedWallet, provider_user_id: `fixture-${n}` })),
      ]);

      const authenticate = jest.fn((req: express.Request, _res: express.Response, next: express.NextFunction) => {
        req.user = { id, device_id: 'fixture' };
        next();
      });
      const app = express().use(express.json()).use(createAccountDeletionRouter(db, authenticate));
      await request(app).delete('/v1/user/data').expect(426, { error: 'Update the app to delete your account' });
      expect(authenticate).not.toHaveBeenCalled();
      const { body } = await request(app).post('/v1/user/data/receipt').expect(200);
      const receipt = String(body.receipt);
      await request(app).delete('/v1/user/data').send({ deletion_protocol: 2, receipt }).expect(202, { state: 'pending' });
      const status = () => request(app).get('/v1/user/data/status').set('Authorization', `DeletionReceipt ${receipt}`);
      await status().expect(200, { state: 'pending' });

      const deps = { db, nowMs: () => Date.now() + 4 * 60_000,
        invalidateDeviceCache: async () => undefined, endBeneficiaryLinkPage: async () => false };
      let result = await drainAccountDeletion(deps);
      expect(result).toBe('progress');
      expect((await user.get()).exists).toBe(true);
      for (let i = 0; i < 20 && result === 'progress'; i++) result = await drainAccountDeletion(deps);
      expect(result).toBe('deleted');
      await status().expect(200, { state: 'deleted' });
      expect((await user.get()).exists).toBe(false);
      expect((await auth.get()).exists).toBe(false);
      expect((await unpaid.get()).exists).toBe(true);
      expect((await links.doc('other').get()).exists).toBe(true);
      expect((await links.where('wallet_id', '==', linkedWallet).get()).empty).toBe(true);
      expect((await ownedApproval.get()).exists).toBe(false);
      expect((await ownedDelivery.get()).exists).toBe(false);
      expect((await otherApproval.get()).exists).toBe(true);
      expect((await otherDelivery.get()).exists).toBe(true);
    } finally {
      await raw.terminate();
      if (oldKey === undefined) delete process.env.RELAY_SIGNING_KEY;
      else process.env.RELAY_SIGNING_KEY = oldKey;
    }
  }, 25_000);
});
