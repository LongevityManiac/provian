import { Router, type RequestHandler } from 'express';
import type { Firestore } from 'firebase-admin/firestore';

export function createAnnouncementPreferenceRouter(db: Firestore, authenticate: RequestHandler): Router {
  const router = Router();
  router.get('/', authenticate, async (req, res, next) => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    try {
      const preference = await db.collection('user_preferences').doc(userId).get();
      const data = preference.data() as { notifications?: { announcements?: unknown } } | undefined;
      res.set('Cache-Control', 'private, no-store').json({ announcements: data?.notifications?.announcements !== false });
    } catch (error) {
      next(error);
    }
  });

  router.put('/', authenticate, async (req, res, next) => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const enabled: unknown = req.body?.announcements;
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'announcements must be a boolean' });
      return;
    }
    try {
      const updated = await db.runTransaction(async tx => {
        const user = await tx.get(db.collection('users').doc(userId));
        if (!user.exists) return false;
        tx.set(db.collection('user_preferences').doc(userId), { notifications: { announcements: enabled } }, { merge: true });
        return true;
      });
      if (!updated) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      res.set('Cache-Control', 'private, no-store').json({ announcements: enabled });
    } catch (error) {
      next(error);
    }
  });
  return router;
}
