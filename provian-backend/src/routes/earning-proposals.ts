/**
 * Public earning-type projection READ routes.
 *
 * GET /v1/pe/earning-proposals - the full projection (queue + rulings + served matrix)
 * GET /v1/pe/earning-proposals/:action_type - one type's status
 *
 * there is NO write form. The submitted envelope is the only submission a
 * contributor makes (an unknown type is sealed record_only and enters the
 * operator queue on first sight). These reads join the pending-policy queue, the
 * operator rulings sidecar, and the SERVED matrix; "live" is computed from the
 * served code + a matched activation digest, never from `pvt_action_policies`, so
 * there is no "accepted" state. Behind the pre-launch surface gate: closed
 * while PUBLIC_LAUNCH is off, opens with everything else.
 */

import { Router, type Request, type Response } from 'express';
import type { AgentBankDeps } from '../core/agent-bank/types';
import { rateLimitIpKey } from '../rate-limit-bucket';
import {
  projectEarningType,
  type EarningTypeProjection,
  type EarningTypeView,
} from '../core/pvt/policy/earning-type-projection';
import { RUNTIME_READ_MODEL_COLLECTION, RUNTIME_READ_MODEL_DOCUMENT } from '../core/pvt/runtime-read-model';
import { RUNTIME_READ_MODEL_PAGES_COLLECTION, type RuntimeReadModelPages } from '../core/pvt/runtime-read-model-pages';

const projectionField = 'earning_type_projection';
const cursorShape = /^([a-f0-9-]{36}):(0|[1-9][0-9]{0,8})$/;

/** The caller's rate-limit address: an IPv6 client by its /64, as the main limiter keys it. */
function clientIpOf(req: Request): string {
  return rateLimitIpKey(req.ip || req.socket.remoteAddress || 'unknown');
}

export function createEarningProposalRouter(deps: AgentBankDeps): Router {
  const { cache, db } = deps;
  const router = Router();

  router.get('/earning-proposals', async (req: Request, res: Response): Promise<void> => {
    try {
      const ipLimit = await cache.checkRateLimit(`rl:earning-browse:ip:${clientIpOf(req)}`, 60, 60);
      if (!ipLimit.allowed) {
        res.status(429).json({ error: 'Rate limit exceeded', retry_after: ipLimit.retryAfter });
        return;
      }
      const statusRaw = typeof req.query.status === 'string' ? req.query.status : undefined;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor.match(cursorShape) : null;
      if (req.query.cursor !== undefined && cursor === null) {
        res.status(400).json({ error: 'Invalid cursor' });
        return;
      }
      const snapshot = await db.collection(RUNTIME_READ_MODEL_COLLECTION).doc(RUNTIME_READ_MODEL_DOCUMENT).get();
      const pages = snapshot.get('pages') as RuntimeReadModelPages | undefined;
      const projection = snapshot.get(projectionField) as Omit<EarningTypeProjection, 'types'> | undefined;
      const field = pages?.fields[projectionField];
      if (!pages || !field || !projection) {
        res.status(503).json({ error: 'Earning proposals are being prepared' });
        return;
      }
      if (cursor && cursor[1] !== pages.generation) {
        res.status(409).json({ error: 'Earning proposals changed. Restart from the first page.' });
        return;
      }
      const index = cursor ? Number(cursor[2]) : 0;
      if (cursor && index >= field.page_count) {
        res.status(400).json({ error: 'Invalid cursor' });
        return;
      }
      const page = field.page_count === 0 ? null : await db.collection(RUNTIME_READ_MODEL_PAGES_COLLECTION)
        .doc(`${pages.generation}:${projectionField}:${index}`).get();
      if (page !== null && !page.exists) {
        res.status(503).json({ error: 'Earning proposals are being prepared' });
        return;
      }
      const rows = (page === null ? [] : JSON.parse(page.get('items_json'))) as EarningTypeView[];
      const types = statusRaw ? rows.filter(row => row.status === statusRaw) : rows;
      const count = statusRaw
        ? (Object.entries(projection.counts).find(([status]) => status === statusRaw)?.[1] ?? 0)
        : field.item_count;
      const nextCursor = index + 1 < field.page_count ? `${pages.generation}:${index + 1}` : null;
      res.set('Cache-Control', 'public, max-age=30');
      res.json({ ...projection, types, count, next_cursor: nextCursor });
    } catch (error) {
      console.error('[EarningProposals] projection failed:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/earning-proposals/:action_type', async (req: Request, res: Response): Promise<void> => {
    try {
      const ipLimit = await cache.checkRateLimit(`rl:earning-get:ip:${clientIpOf(req)}`, 60, 60);
      if (!ipLimit.allowed) {
        res.status(429).json({ error: 'Rate limit exceeded', retry_after: ipLimit.retryAfter });
        return;
      }
      const actionType = req.params.action_type ?? '';
      const view = await projectEarningType(db, actionType);
      if (!view) {
        res.status(404).json({ error: 'action type not seen', action_type: actionType });
        return;
      }
      res.json(view);
    } catch (error) {
      console.error('[EarningProposals] single projection failed:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
}
