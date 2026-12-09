import express from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import request from 'supertest';
import { createFakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
import { createAnnouncementPreferenceRouter } from './announcement-preference';

describe('wallet announcement preference', () => {
  function fixture() {
    const db = createFakeFirestore();
    const app = express();
    app.use(express.json());
    app.use('/v1/users/me/announcement-preference', createAnnouncementPreferenceRouter(db as unknown as Firestore, (req, res, next) => {
      if (req.headers.authorization !== 'Bearer verified-wallet') {
        res.sendStatus(401);
        return;
      }
      req.user = { id: 'owner', device_id: 'phone' };
      next();
    }));
    return { app, db };
  }

  const path = '/v1/users/me/announcement-preference';

  it('defaults to enabled and writes only the verified owner’s nested announcement preference', async () => {
    const { app, db } = fixture();
    await db.collection('users').doc('owner').set({ active: true });
    await db.collection('user_preferences').doc('owner').set({
      notifications: { dailySpendingDigest: true, recovery: false }, accessibility: true,
    });

    const get = () => request(app).get(path).set('Authorization', 'Bearer verified-wallet');
    const put = (value: Record<string, unknown>) => request(app).put(path).set('Authorization', 'Bearer verified-wallet').send(value);
    expect((await get()).body).toEqual({ announcements: true });
    expect((await put({ announcements: false, user_id: 'other', notifications: { recovery: true } })).body)
      .toEqual({ announcements: false });
    expect((await get()).body).toEqual({ announcements: false });
    expect(db.store.get('user_preferences/owner')).toEqual({
      notifications: { announcements: false, dailySpendingDigest: true, recovery: false }, accessibility: true,
    });
    expect(db.store.has('user_preferences/other')).toBe(false);
    expect((await put({ announcements: true })).body).toEqual({ announcements: true });
    expect((await get()).body).toEqual({ announcements: true });
  });

  it('refuses unauthenticated, malformed and deleted-account writes', async () => {
    const { app, db } = fixture();
    expect((await request(app).put(path).send({ announcements: false })).status).toBe(401);
    expect((await request(app).put(path).set('Authorization', 'Bearer verified-wallet').send({ announcements: 'false' })).status).toBe(400);
    expect((await request(app).put(path).set('Authorization', 'Bearer verified-wallet').send({ announcements: false })).status).toBe(404);
    expect(db.store.has('user_preferences/owner')).toBe(false);
  });
});
