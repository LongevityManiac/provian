import { Router, type RequestHandler } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { beginAccountDeletion, prepareAccountDeletionReceipt, readAccountDeletionState } from '../core/wallet/account-deletion-state';

const PATH = '/v1/user/data';
const writeHeaders: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};

export function createAccountDeletionRouter(db: Firestore, authenticate: RequestHandler): Router {
  const router = Router();

  router.post(`${PATH}/receipt`, writeHeaders, authenticate, async (req, res, next) => {
    try {
      const receipt = await prepareAccountDeletionReceipt(db, req.user!.id);
      if (receipt === null) res.status(404).json({ error: 'Account not found' });
      else res.json({ receipt });
    } catch (error) { next(error); }
  });

  router.delete(PATH, writeHeaders, (req, res, next) => {
    if (req.body?.deletion_protocol !== 2) {
      res.status(426).json({ error: 'Update the app to delete your account' });
      return;
    }
    next();
  }, authenticate, async (req, res, next) => {
    try {
      const { receipt } = req.body as { receipt?: unknown };
      const state = typeof receipt === 'string' ? await beginAccountDeletion(db, req.user!.id, receipt) : null;
      if (state === null) res.status(409).json({ error: 'Deletion receipt does not match the account' });
      else res.status(202).json({ state });
    } catch (error) { next(error); }
  });

  router.get(`${PATH}/status`, writeHeaders, async (req, res, next) => {
    try {
      const receipt = req.get('authorization')?.match(/^DeletionReceipt ([0-9a-f]{64}\.[0-9a-f]{64})$/)?.[1];
      const state = receipt ? await readAccountDeletionState(db, receipt) : null;
      if (state === null) res.status(404).json({ error: 'Deletion request not found' });
      else res.json({ state });
    } catch (error) { next(error); }
  });

  return router;
}
