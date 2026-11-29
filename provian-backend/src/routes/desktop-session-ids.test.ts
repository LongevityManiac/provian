/**
 * POST /v1/capture/desktop-session-ids — the desktop observer's session-id verdicts, tallied per
 * provider and page shape with nothing about the person or device.
 *
 * RED controls: a route without device auth fails the 401 case; a parser that accepts a URL, an
 * id or an extra key fails the "no person data" cases; a tally that forgets an earlier verdict
 * fails the "with id after without" case; the shape pattern is bound to the SDK's own copy.
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../core/pvt/__test-helpers__/fake-firestore';
/** A distinct valid first route word per index (a, b, … z, ba, bb …). */
const word = (i: number): string => (i < 26 ? String.fromCharCode(97 + i) : word(Math.floor(i / 26)) + String.fromCharCode(97 + (i % 26)));

import {
  DESKTOP_SESSION_ID_HEALTH_COLLECTION,
  DESKTOP_SESSION_ID_SHAPE_PATTERN,
  MAX_TALLY_SHAPES,
  applyDesktopSessionIdReport,
  createDesktopSessionIdsRouter,
  parseDesktopSessionIdReport,
} from './desktop-session-ids';

const allow: RequestHandler = (_req, _res, next) => next();
const deny: RequestHandler = (_req, res) => { res.status(401).json({ error: 'unauthorized' }); };
const body = (o: Record<string, unknown> = {}) => ({
  schema: 'desktop_session_ids/v1', provider: 'perplexity',
  shapes: [{ shape: '/session/:id', pages: 3, pages_with_id: 0 }], ...o,
});

function app(auth: RequestHandler = allow, nowMs = 1_000) {
  const db = createFakeFirestore();
  const a = express();
  a.use(express.json());
  a.use('/v1/capture', createDesktopSessionIdsRouter({ db: db as unknown as Firestore, authenticateDevice: auth, now: () => nowMs }));
  return { a, db };
}

describe('POST /v1/capture/desktop-session-ids', () => {
  it('requires device auth', async () => {
    const { a } = app(deny);
    expect((await request(a).post('/v1/capture/desktop-session-ids').send(body())).status).toBe(401);
  });

  it('tallies a "no session id" verdict per provider and shape, with no person or device data', async () => {
    const { a, db } = app();
    const res = await request(a).post('/v1/capture/desktop-session-ids').send(body());
    expect(res.status).toBe(204);
    const snap = await db.collection(DESKTOP_SESSION_ID_HEALTH_COLLECTION).doc('perplexity').get();
    expect(snap.data()).toEqual({
      schema: 'desktop_session_id_health/v1', provider: 'perplexity', updated_at_ms: 1_000,
      shapes: [{
        shape: '/session/:id', last_with_id_at_ms: null, last_without_id_at_ms: 1_000,
        with_id_reports: 0, without_id_reports: 1, updated_at_ms: 1_000,
      }],
    });
  });

  it('refuses anything beyond the shape tally (a device id, a URL, an id, text, an unknown provider)', async () => {
    const { a } = app();
    const bad = [
      body({ device_id: 'd1' }),
      body({ provider: 'someone-else' }),
      body({ shapes: [{ shape: 'https://www.perplexity.ai/session/bd1ba34a', pages: 1, pages_with_id: 0 }] }),
      body({ shapes: [{ shape: '/session/bd1ba34a-f750-487b-8640-d2491123fcbb', pages: 1, pages_with_id: 0 }] }),
      body({ shapes: [{ shape: '/search/What-Is-My-Question', pages: 1, pages_with_id: 0 }] }),
      body({ shapes: [{ shape: '/session/:id', pages: 1, pages_with_id: 0, title: 'hello' }] }),
      body({ shapes: [{ shape: '/session/:id', pages: 1, pages_with_id: 2 }] }),
      body({ shapes: [{ shape: '/session/:id', pages: 0, pages_with_id: 0 }] }),
      body({ shapes: [] }),
      body({ shapes: [{ shape: '/a/:id', pages: 1, pages_with_id: 0 }, { shape: '/a/:id', pages: 1, pages_with_id: 0 }] }),
      body({ shapes: Array.from({ length: 9 }, (_, i) => ({ shape: `/${word(i)}/:id`, pages: 1, pages_with_id: 0 })) }),
      body({ schema: 'chat_markers/v1' }),
    ];
    for (const b of bad) expect((await request(a).post('/v1/capture/desktop-session-ids').send(b)).status).toBe(400);
  });
});

describe('production wiring', () => {
  it('the router built as server.ts builds it (no injected auth) refuses a request without device credentials', async () => {
    const db = createFakeFirestore();
    const a = express();
    a.use(express.json());
    a.use('/v1/capture', createDesktopSessionIdsRouter({ db: db as unknown as Firestore }));
    const res = await request(a).post('/v1/capture/desktop-session-ids').send(body());
    expect(res.status).toBe(401);
    expect((await db.collection(DESKTOP_SESSION_ID_HEALTH_COLLECTION).doc('perplexity').get()).exists).toBe(false);
    const bad = await request(a).post('/v1/capture/desktop-session-ids').set('Authorization', 'DeviceKey pdk_x:pds_y').send(body());
    expect(bad.status).toBe(401);
  });
  it('server.ts mounts the router with its default (device) auth', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../server.ts'), 'utf8');
    expect(src).toContain("app.use('/v1/capture', createDesktopSessionIdsRouter({ db }));");
  });
});

describe('applyDesktopSessionIdReport', () => {
  const report = (shapes: { shape: string; pages: number; pages_with_id: number }[]) =>
    parseDesktopSessionIdReport(body({ shapes }))!;

  it('keeps each shape\'s last "with id" and last "without id" times apart', () => {
    const a = applyDesktopSessionIdReport(undefined, report([{ shape: '/session/:id', pages: 2, pages_with_id: 0 }]), 10);
    const b = applyDesktopSessionIdReport(a, report([
      { shape: '/session/:id', pages: 1, pages_with_id: 1 },
      { shape: '/search/:id', pages: 1, pages_with_id: 1 },
    ]), 20);
    const session = b.shapes.find(s => s.shape === '/session/:id')!;
    expect(session).toMatchObject({ last_with_id_at_ms: 20, last_without_id_at_ms: 10, with_id_reports: 1, without_id_reports: 1 });
    expect(b.shapes.find(s => s.shape === '/search/:id')).toMatchObject({ last_with_id_at_ms: 20, last_without_id_at_ms: null });
  });

  it('RED: an hour where some pages of a shape yielded an id and some did not reads as "no session id"', () => {
    const a = applyDesktopSessionIdReport(undefined, report([{ shape: '/chat/:id', pages: 4, pages_with_id: 4 }]), 10);
    const b = applyDesktopSessionIdReport(a, report([{ shape: '/chat/:id', pages: 6, pages_with_id: 1 }]), 20);
    expect(b.shapes[0]).toMatchObject({ last_with_id_at_ms: 10, last_without_id_at_ms: 20, with_id_reports: 1, without_id_reports: 1 });
  });

  it('refuses a shape that keeps a word below the first segment', () => {
    expect(parseDesktopSessionIdReport(body({ shapes: [{ shape: '/spaces/travel/:id', pages: 1, pages_with_id: 0 }] }))).toBeNull();
    expect(parseDesktopSessionIdReport(body({ shapes: [{ shape: '/spaces/:x/:id', pages: 1, pages_with_id: 0 }] }))).not.toBeNull();
  });

  it('a shape not in the report keeps its tally', () => {
    const a = applyDesktopSessionIdReport(undefined, report([{ shape: '/thread/:id', pages: 1, pages_with_id: 0 }]), 10);
    const b = applyDesktopSessionIdReport(a, report([{ shape: '/session/:id', pages: 1, pages_with_id: 1 }]), 20);
    expect(b.shapes.find(s => s.shape === '/thread/:id')).toMatchObject({ last_without_id_at_ms: 10, without_id_reports: 1 });
  });

  it(`keeps at most ${MAX_TALLY_SHAPES} shapes, dropping the least recently reported`, () => {
    let doc = applyDesktopSessionIdReport(undefined, report([{ shape: '/old/:id', pages: 1, pages_with_id: 0 }]), 1);
    for (let i = 0; i < MAX_TALLY_SHAPES; i++) {
      doc = applyDesktopSessionIdReport(doc, report([{ shape: `/${word(i)}/:id`, pages: 1, pages_with_id: 1 }]), 10 + i);
    }
    expect(doc.shapes).toHaveLength(MAX_TALLY_SHAPES);
    expect(doc.shapes.some(s => s.shape === '/old/:id')).toBe(false);
  });
});

describe('the shape pattern is the SDK\'s own', () => {
  it('matches the pattern session-id-health.ts exports, byte for byte', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../provian-agent-sdk/src/observer/plugins/llm-session/session-id-health.ts'), 'utf8');
    const m = src.match(/export const SESSION_ID_SHAPE_PATTERN = (\/.*\/);/);
    expect(m).not.toBeNull();
    expect(m![1]).toBe(DESKTOP_SESSION_ID_SHAPE_PATTERN.toString());
  });
});
