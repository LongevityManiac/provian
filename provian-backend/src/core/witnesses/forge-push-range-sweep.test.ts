/**
 * The held push-range sweep is fair and finite: a fresh push is never starved by a
 * backlog of ranges waiting on their backoff, and a range that never becomes
 * readable is closed for good with its reason, never retried forever.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { sweepForgePushRanges } from './forge-push-range-sweep';
import {
  FORGE_PUSH_RANGE_MAX_AGE_MS,
  FORGE_PUSH_RANGES_COLLECTION,
  holdForgePushRange,
  type ForgePushRangeRecord,
  type ForgePushRangeStep,
} from './forge-push-ranges';
import { makeWitnessFakeDeps } from './__test-helpers__/witness-fake-deps';

const sha = (n: number): string => n.toString(16).padStart(40, 'a');

async function hold(db: Firestore, delivery: string, nowMs: number): Promise<void> {
  await holdForgePushRange(db, {
    provider: 'github', installation_id: '42', project_path: 'o/r', install_user_id: 'u1', delivery_id: delivery,
    branch: 'main', tip_sha: sha(Number.parseInt(delivery.replace(/\D/g, '') || '1', 10) + 1), base_sha: sha(9999),
    pusher: {}, received_at_ms: nowMs, reason: 'delivery_list_truncated', nowMs,
  });
}

describe('sweepForgePushRanges', () => {
  it('reads a fresh range ahead of a backlog of stuck ones (RED: oldest-due alone starves it)', async () => {
    const { deps, store } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    const t0 = Date.now();
    for (let i = 0; i < 30; i += 1) await hold(db, `stuck${i}`, t0);
    const asked: string[] = [];
    const expanders = {
      github: async (_d: unknown, range: ForgePushRangeRecord): Promise<ForgePushRangeStep> => {
        asked.push(range.delivery_id);
        return range.delivery_id.startsWith('fresh') ? { kind: 'done', recorded: 1 } : { kind: 'retry', reason: 'github_down' };
      },
    } as never;
    // The backlog's first ask: all retried, each now due again after its backoff.
    await sweepForgePushRanges(deps as never, { nowMs: t0 + 1000, limit: 30, expanders });
    // Two days on, the whole backlog is due again (oldest due first), and a new push arrives.
    const t1 = t0 + 2 * 24 * 3600 * 1000;
    await hold(db, 'fresh1', t1);
    asked.length = 0;
    const swept = await sweepForgePushRanges(deps as never, { nowMs: t1 + 1000, limit: 25, expanders });
    expect(asked).toContain('fresh1');
    expect(swept.done).toBe(1);
    expect(swept.scanned).toBe(25);
    const fresh = [...store.get(FORGE_PUSH_RANGES_COLLECTION)!.values()].find((r) => r.delivery_id === 'fresh1');
    expect(fresh).toMatchObject({ state: 'done', fresh_due_at_ms: null });
  });

  it('a range never readable within its window is closed for good with its reason, not asked again', async () => {
    const { deps, store } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    const t0 = Date.now();
    await hold(db, 'old1', t0);
    let asked = 0;
    const expanders = { github: async (): Promise<ForgePushRangeStep> => { asked += 1; return { kind: 'retry', reason: 'compare_http_404_without_token' }; } } as never;
    await sweepForgePushRanges(deps as never, { nowMs: t0 + 1000, expanders });
    expect(asked).toBe(1);
    const later = t0 + FORGE_PUSH_RANGE_MAX_AGE_MS + 24 * 3600 * 1000;
    expect((await sweepForgePushRanges(deps as never, { nowMs: later, expanders })).abandoned).toBe(1);
    expect(asked).toBe(1);
    expect([...store.get(FORGE_PUSH_RANGES_COLLECTION)!.values()][0]).toMatchObject({
      state: 'done', due_at_ms: null, last_reason: 'range_expired:compare_http_404_without_token',
    });
    expect((await sweepForgePushRanges(deps as never, { nowMs: later + 3600 * 1000, expanders })).scanned).toBe(0);
  });
});
