/**
 * POST /v1/capture/desktop-session-ids — the desktop observer says whether a provider's
 * conversation pages still yield a session id from the provider catalog.
 *
 * The desktop observer splits a provider's sessions by the thread id it reads from the page URL.
 * When a provider changes its chat URLs, the catalog's regex stops matching, every thread on that
 * provider merges into one session, and nothing on screen shows it. Each daemon judges the
 * provider pages the person works on (new-chat, home and other non-conversation pages are never
 * judged) and once an hour sends, per provider, each page shape it saw and how many of those pages
 * yielded a session id. The relay keeps one tally per provider in `desktop_session_id_health_v1`;
 * the operator's Command Center raises an alarm when a shape's latest verdict is "no session id".
 *
 * The body carries the provider and, per shape, two counts. A shape is the page path with only a
 * plain first route word kept and every deeper segment replaced by `:id` or `:x`; no URL, id, slug,
 * name or text is accepted. Nothing about the person or device is stored: the tally has no device, wallet or user
 * id. Device auth keeps it to registered daemons; the global `/v1` rate limit bounds it.
 *
 * Outside the money path: this never touches a PE, a mint, or any owner state.
 */

import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { CHAT_MARKER_PROVIDERS } from './chat-markers';
import { createDeviceAuthMiddleware } from './middleware/device-auth';

export const DESKTOP_SESSION_ID_HEALTH_COLLECTION = 'desktop_session_id_health_v1';

/**
 * The only shapes accepted. The SDK's `SESSION_ID_SHAPE_PATTERN` (session-id-health.ts) is the
 * same pattern; a test binds the two.
 */
export const DESKTOP_SESSION_ID_SHAPE_PATTERN = /^\/(?:[a-z]{1,16}|:id|:x)(?:\/(?::id|:x)){0,5}$/;
/** Shapes per report (the SDK's MAX_SHAPES_PER_REPORT). */
export const MAX_REPORT_SHAPES = 8;
/** Shapes kept per provider; the least recently reported is dropped first. */
export const MAX_TALLY_SHAPES = 32;

export interface DesktopSessionIdShape {
  shape: string;
  pages: number;
  pages_with_id: number;
}

export interface DesktopSessionIdReport {
  provider: string;
  shapes: DesktopSessionIdShape[];
}

export interface DesktopSessionIdShapeTally {
  shape: string;
  last_with_id_at_ms: number | null;
  last_without_id_at_ms: number | null;
  with_id_reports: number;
  without_id_reports: number;
  updated_at_ms: number;
}

export interface DesktopSessionIdHealthDoc {
  schema: 'desktop_session_id_health/v1';
  provider: string;
  shapes: DesktopSessionIdShapeTally[];
  updated_at_ms: number;
}

const BODY_KEYS = new Set(['schema', 'provider', 'shapes']);
const SHAPE_KEYS = new Set(['shape', 'pages', 'pages_with_id']);

function count(n: unknown, min: number): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= 100_000;
}

/** Strict parse: unknown keys, providers or shapes are refused, never stored. */
export function parseDesktopSessionIdReport(body: unknown): DesktopSessionIdReport | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some(k => !BODY_KEYS.has(k))) return null;
  if (b.schema !== 'desktop_session_ids/v1') return null;
  if (typeof b.provider !== 'string' || !CHAT_MARKER_PROVIDERS.includes(b.provider)) return null;
  if (!Array.isArray(b.shapes) || b.shapes.length === 0 || b.shapes.length > MAX_REPORT_SHAPES) return null;
  const shapes: DesktopSessionIdShape[] = [];
  const seen = new Set<string>();
  for (const raw of b.shapes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const s = raw as Record<string, unknown>;
    if (Object.keys(s).some(k => !SHAPE_KEYS.has(k))) return null;
    if (typeof s.shape !== 'string' || !DESKTOP_SESSION_ID_SHAPE_PATTERN.test(s.shape) || seen.has(s.shape)) return null;
    if (!count(s.pages, 1) || !count(s.pages_with_id, 0) || s.pages_with_id > s.pages) return null;
    seen.add(s.shape);
    shapes.push({ shape: s.shape, pages: s.pages, pages_with_id: s.pages_with_id });
  }
  return { provider: b.provider, shapes };
}

/**
 * The tally after one report. Pure. A shape's verdict is "with id" only when every page of that
 * shape yielded one: a provider that changes its id format under an unchanged path leaves old
 * threads matching and new ones not, and that hour must read as "no session id".
 */
export function applyDesktopSessionIdReport(
  prev: Partial<DesktopSessionIdHealthDoc> | undefined,
  r: DesktopSessionIdReport,
  nowMs: number,
): DesktopSessionIdHealthDoc {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const at = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const byShape = new Map<string, DesktopSessionIdShapeTally>();
  for (const raw of Array.isArray(prev?.shapes) ? prev.shapes : []) {
    if (!raw || typeof raw !== 'object' || typeof raw.shape !== 'string') continue;
    byShape.set(raw.shape, {
      shape: raw.shape,
      last_with_id_at_ms: at(raw.last_with_id_at_ms),
      last_without_id_at_ms: at(raw.last_without_id_at_ms),
      with_id_reports: num(raw.with_id_reports),
      without_id_reports: num(raw.without_id_reports),
      updated_at_ms: num(raw.updated_at_ms),
    });
  }
  for (const s of r.shapes) {
    const p = byShape.get(s.shape);
    const withId = s.pages_with_id === s.pages;
    byShape.set(s.shape, {
      shape: s.shape,
      last_with_id_at_ms: withId ? nowMs : p?.last_with_id_at_ms ?? null,
      last_without_id_at_ms: withId ? p?.last_without_id_at_ms ?? null : nowMs,
      with_id_reports: (p?.with_id_reports ?? 0) + (withId ? 1 : 0),
      without_id_reports: (p?.without_id_reports ?? 0) + (withId ? 0 : 1),
      updated_at_ms: nowMs,
    });
  }
  const shapes = [...byShape.values()]
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms || a.shape.localeCompare(b.shape))
    .slice(0, MAX_TALLY_SHAPES);
  return { schema: 'desktop_session_id_health/v1', provider: r.provider, shapes, updated_at_ms: nowMs };
}

export interface DesktopSessionIdsRouterDeps {
  db: Firestore;
  /** Device auth; defaults to the relay's device-auth middleware. */
  authenticateDevice?: RequestHandler;
  now?: () => number;
}

export function createDesktopSessionIdsRouter(deps: DesktopSessionIdsRouterDeps): Router {
  const router = Router();
  const now = deps.now ?? (() => Date.now());
  const authenticateDevice = deps.authenticateDevice ?? createDeviceAuthMiddleware(deps.db);
  router.post('/desktop-session-ids', authenticateDevice, async (req: Request, res: Response) => {
    const report = parseDesktopSessionIdReport(req.body);
    if (!report) {
      res.status(400).json({ error: 'invalid_desktop_session_id_report' });
      return;
    }
    try {
      const ref = deps.db.collection(DESKTOP_SESSION_ID_HEALTH_COLLECTION).doc(report.provider);
      await deps.db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        const prev = snap.exists ? (snap.data() as Partial<DesktopSessionIdHealthDoc>) : undefined;
        tx.set(ref, applyDesktopSessionIdReport(prev, report, now()));
      });
      res.status(204).end();
    } catch {
      res.status(503).json({ error: 'desktop_session_id_report_unavailable' });
    }
  });
  return router;
}
