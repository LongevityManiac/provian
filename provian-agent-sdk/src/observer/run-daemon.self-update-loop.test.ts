/**
 * startSelfUpdateLoop cadence ((1B)) — a fail-closed update must RETRY on the
 * daemon's own next tick, not rest on an old release for a full 6 h poll.
 *
 * The loop is self-scheduling: a TRANSIENT outcome (pending_bundle / bundle_hash_
 * mismatch / bundle_fetch_failed / apply_failed) schedules the next tick on the FAST
 * retry cadence with a bounded backoff; a TERMINAL outcome returns to the slow poll.
 * These tests drive only NON-applying outcomes (pending_bundle, no_manifest) so the
 * real apply/re-exec path (process.exit(0)) is never reached.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startSelfUpdateLoop, RELEASE_CLOCK_TICK_MS, type SelfUpdateLoopHandle } from './run-daemon';
import { RELEASE_RETRY_INTERVAL_MS } from './self-update';

const SLOW = 6 * 60 * 60 * 1000;

function observerWith(fetchManifest: () => Promise<{ body: unknown; bytes: number; pending?: boolean }>) {
  return {
    fetchReleaseManifest: fetchManifest,
    fetchReleaseBundle: async () => Buffer.from('unused'),
    log: () => {},
  } as never;
}

describe('startSelfUpdateLoop cadence ((1B))', () => {
  let dir: string;
  let target: string;
  let handle: SelfUpdateLoopHandle | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-update-loop-'));
    target = path.join(dir, 'agent.js');
    fs.writeFileSync(target, Buffer.from('OLD BYTES'));
  });
  afterEach(() => {
    handle?.stop();
    handle = null;
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('transient -> FAST retry (with bounded backoff); terminal -> SLOW poll', async () => {
    // tick 1: pending (transient), tick 2: pending (transient), tick 3+: no_manifest (terminal)
    const manifest = vi.fn<() => Promise<{ body: unknown; bytes: number; pending?: boolean }>>()
      .mockResolvedValueOnce({ body: null, bytes: 0, pending: true })
      .mockResolvedValueOnce({ body: null, bytes: 0, pending: true })
      .mockRejectedValue(new Error('ECONNREFUSED')); // -> no_manifest (terminal)

    handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW });

    // Initial tick runs immediately (not via a timer).
    await vi.advanceTimersByTimeAsync(0);
    expect(manifest).toHaveBeenCalledTimes(1);

    // Transient -> fast retry at RELEASE_RETRY_INTERVAL_MS. Not before.
    await vi.advanceTimersByTimeAsync(RELEASE_RETRY_INTERVAL_MS - 1);
    expect(manifest).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(manifest).toHaveBeenCalledTimes(2); // tick 2 — the daemon RETRIED on its own next tick

    // Second consecutive transient -> backoff DOUBLED (2 × fast). It must NOT fire at the
    // single fast interval (that would be red — the backoff isn't bounding retries).
    await vi.advanceTimersByTimeAsync(RELEASE_RETRY_INTERVAL_MS);
    expect(manifest).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(RELEASE_RETRY_INTERVAL_MS);
    expect(manifest).toHaveBeenCalledTimes(3); // tick 3 fired at 2 × fast

    // tick 3 was TERMINAL (no_manifest) -> next tick is on the SLOW cadence. A fast
    // interval (even many) must NOT fire it — the CONTROL that terminal != fast.
    await vi.advanceTimersByTimeAsync(RELEASE_RETRY_INTERVAL_MS * 10);
    expect(manifest).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(SLOW);
    expect(manifest).toHaveBeenCalledTimes(4); // slow poll fired
  });

  it('stop() cancels the pending tick — no further polls', async () => {
    const manifest = vi.fn<() => Promise<{ body: unknown; bytes: number; pending?: boolean }>>()
      .mockResolvedValue({ body: null, bytes: 0, pending: true });
    handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW });
    await vi.advanceTimersByTimeAsync(0);
    expect(manifest).toHaveBeenCalledTimes(1);
    handle.stop();
    await vi.advanceTimersByTimeAsync(RELEASE_RETRY_INTERVAL_MS * 5 + SLOW);
    expect(manifest).toHaveBeenCalledTimes(1); // stopped — never ticked again
  });

  // A suspended machine: the clock moves on and no timer runs. `vi.setSystemTime` moves the clock
  // without firing a timer, which is what a suspend does to a process.
  describe('the wait is measured by the clock', () => {
    const noManifest = () => vi.fn<() => Promise<{ body: unknown; bytes: number; pending?: boolean }>>()
      .mockRejectedValue(new Error('ECONNREFUSED')); // -> no_manifest (terminal): the slow poll

    it('a machine suspended past its next check runs it within one clock tick of waking', async () => {
      const manifest = noManifest();
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW });
      await vi.advanceTimersByTimeAsync(0);
      expect(manifest).toHaveBeenCalledTimes(1);

      // Ten minutes awake, then suspended for the whole poll interval.
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      vi.setSystemTime(Date.now() + SLOW);
      expect(manifest).toHaveBeenCalledTimes(1); // suspended: nothing ran

      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS);
      expect(manifest).toHaveBeenCalledTimes(2); // awake for one tick: the overdue check ran

      // The next wait starts from that check: another tick awake does not check again.
      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS * 5);
      expect(manifest).toHaveBeenCalledTimes(2);
    });

    it('CONTROL: the same time awake with no suspend does not check (the clock, not the tick, makes it due)', async () => {
      const manifest = noManifest();
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + RELEASE_CLOCK_TICK_MS);
      expect(manifest).toHaveBeenCalledTimes(1);
    });

    it('many short wakes add up: a box awake a few minutes at a time still checks once the interval has passed', async () => {
      const manifest = noManifest();
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW });
      await vi.advanceTimersByTimeAsync(0);
      // Twelve wakes of three minutes, each followed by 27 minutes suspended: 36 minutes awake, 6 hours on the clock.
      for (let i = 0; i < 11; i += 1) {
        await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
        vi.setSystemTime(Date.now() + 27 * 60 * 1000);
      }
      expect(manifest).toHaveBeenCalledTimes(1); // 5 h 30 min on the clock: not due yet
      await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
      vi.setSystemTime(Date.now() + 27 * 60 * 1000);
      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS);
      expect(manifest).toHaveBeenCalledTimes(2);
    });

    it('a clock set back never delays a check: it still runs after the interval awake', async () => {
      const manifest = noManifest();
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW });
      await vi.advanceTimersByTimeAsync(0);
      vi.setSystemTime(Date.now() - 24 * 60 * 60 * 1000);
      await vi.advanceTimersByTimeAsync(SLOW - 1);
      expect(manifest).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(manifest).toHaveBeenCalledTimes(2);
    });

    it('a transient retry is not stretched or shortened by the clock tick', async () => {
      const manifest = vi.fn<() => Promise<{ body: unknown; bytes: number; pending?: boolean }>>()
        .mockResolvedValue({ body: null, bytes: 0, pending: true });
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW });
      await vi.advanceTimersByTimeAsync(0);
      // Retries at 1, then 2, then 4 minutes after the one before: 1, 3 and 7 minutes in.
      await vi.advanceTimersByTimeAsync(RELEASE_RETRY_INTERVAL_MS * 7 - 1);
      expect(manifest).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(manifest).toHaveBeenCalledTimes(4);
    });
  });
});
