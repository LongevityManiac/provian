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
import { requestUpdateCheck } from './self-update-io';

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
  /** Where `provian update` leaves its request; a file of this test's own, never the home one. */
  let requestFile: string;
  let handle: SelfUpdateLoopHandle | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-update-loop-'));
    target = path.join(dir, 'agent.js');
    fs.writeFileSync(target, Buffer.from('OLD BYTES'));
    requestFile = path.join(dir, 'requests', 'update');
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

    handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });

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
    handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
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
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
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
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + RELEASE_CLOCK_TICK_MS);
      expect(manifest).toHaveBeenCalledTimes(1);
    });

    it('many short wakes add up: a box awake a few minutes at a time still checks once the interval has passed', async () => {
      const manifest = noManifest();
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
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
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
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
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
      await vi.advanceTimersByTimeAsync(0);
      // Retries at 1, then 2, then 4 minutes after the one before: 1, 3 and 7 minutes in.
      await vi.advanceTimersByTimeAsync(RELEASE_RETRY_INTERVAL_MS * 7 - 1);
      expect(manifest).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(manifest).toHaveBeenCalledTimes(4);
    });
  });

  describe('a request (`provian update`) is answered now', () => {
    const noManifest = () => vi.fn<() => Promise<{ body: unknown; bytes: number; pending?: boolean }>>()
      .mockRejectedValue(new Error('ECONNREFUSED')); // -> no_manifest (terminal): the slow poll

    it('a request left for the observer is checked within one clock tick, once, and the request is taken', async () => {
      const manifest = noManifest();
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
      await vi.advanceTimersByTimeAsync(0);
      expect(manifest).toHaveBeenCalledTimes(1);
      requestUpdateCheck(requestFile);
      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS);
      expect(manifest).toHaveBeenCalledTimes(2);
      expect(fs.existsSync(requestFile)).toBe(false);
      // The request is spent: more ticks check nothing until the next real wait is over.
      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS * 10);
      expect(manifest).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(SLOW);
      expect(manifest).toHaveBeenCalledTimes(3); // one wait armed after the requested check, not two
    });

    it('CONTROL: with no request, the same tick checks nothing', async () => {
      const manifest = noManifest();
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS);
      expect(manifest).toHaveBeenCalledTimes(1);
    });

    it('a request that arrives while a check is running is answered by that check, not by a second one', async () => {
      let release: (() => void) | null = null;
      const manifest = vi.fn<() => Promise<{ body: unknown; bytes: number; pending?: boolean }>>()
        .mockRejectedValueOnce(new Error('ECONNREFUSED'))
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { release = () => reject(new Error('ECONNREFUSED')); }))
        .mockRejectedValue(new Error('ECONNREFUSED'));
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
      await vi.advanceTimersByTimeAsync(0);
      requestUpdateCheck(requestFile);
      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS);
      expect(manifest).toHaveBeenCalledTimes(2); // the requested check, still running
      requestUpdateCheck(requestFile); // asked again meanwhile
      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS * 3);
      expect(manifest).toHaveBeenCalledTimes(2);
      release!();
      await vi.advanceTimersByTimeAsync(0);
      // The second request was left after that check began, so it is still owed one check.
      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS);
      expect(manifest).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS * 5);
      expect(manifest).toHaveBeenCalledTimes(3);
    });

    it('stop() also stops answering requests', async () => {
      const manifest = noManifest();
      handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
      await vi.advanceTimersByTimeAsync(0);
      handle.stop();
      requestUpdateCheck(requestFile);
      await vi.advanceTimersByTimeAsync(RELEASE_CLOCK_TICK_MS * 3);
      expect(manifest).toHaveBeenCalledTimes(1);
    });
  });
});

describe('startSelfUpdateLoop — a request delivered by the watcher', () => {
  let dir: string;
  let target: string;
  let requestFile: string;
  let handle: SelfUpdateLoopHandle | null = null;
  /** The watcher handed to the loop; the test calls it as the OS would on a new request. */
  let deliver: (() => void) | null = null;
  const watchRequests = (onRequest: () => void): (() => void) => {
    deliver = onRequest;
    return () => { deliver = null; };
  };
  const MIN = 60 * 1000;

  beforeEach(() => {
    vi.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-update-deliver-'));
    target = path.join(dir, 'agent.js');
    fs.writeFileSync(target, Buffer.from('OLD BYTES'));
    requestFile = path.join(dir, 'requests', 'update');
    deliver = null;
  });
  afterEach(() => {
    handle?.stop();
    handle = null;
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('starts the check at once, cancels the wait that was armed and arms exactly one new wait', async () => {
    const manifest = vi.fn<() => Promise<{ body: unknown; bytes: number; pending?: boolean }>>().mockRejectedValue(new Error('ECONNREFUSED'));
    handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile, watchRequests });
    await vi.advanceTimersByTimeAsync(0);
    expect(manifest).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    requestUpdateCheck(requestFile);
    deliver!();
    await vi.advanceTimersByTimeAsync(0);
    expect(manifest).toHaveBeenCalledTimes(2); // at once, not at the next clock tick
    expect(fs.existsSync(requestFile)).toBe(false);
    // The wait armed at the start would end 6 h after the start. It was cancelled: nothing then.
    await vi.advanceTimersByTimeAsync(SLOW - 10 * MIN + MIN);
    expect(manifest).toHaveBeenCalledTimes(2);
    // The one wait armed after the requested check ends 6 h after that check.
    await vi.advanceTimersByTimeAsync(9 * MIN);
    expect(manifest).toHaveBeenCalledTimes(3);
    // And one wait follows it, not two.
    await vi.advanceTimersByTimeAsync(SLOW - MIN);
    expect(manifest).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(manifest).toHaveBeenCalledTimes(4);
  });

  it('a request delivered while a check is running starts no second check', async () => {
    let finish: (() => void) | null = null;
    const manifest = vi.fn<() => Promise<{ body: unknown; bytes: number; pending?: boolean }>>()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { finish = () => reject(new Error('ECONNREFUSED')); }))
      .mockRejectedValue(new Error('ECONNREFUSED'));
    handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile, watchRequests });
    await vi.advanceTimersByTimeAsync(0);
    deliver!();
    await vi.advanceTimersByTimeAsync(0);
    expect(manifest).toHaveBeenCalledTimes(2); // running, not finished
    deliver!();
    deliver!();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(manifest).toHaveBeenCalledTimes(2); // one check at a time
    finish!();
    await vi.advanceTimersByTimeAsync(0);
    expect(manifest).toHaveBeenCalledTimes(2);
    // One wait was armed when that check finished.
    await vi.advanceTimersByTimeAsync(SLOW - MIN);
    expect(manifest).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(manifest).toHaveBeenCalledTimes(3);
  });

  it('after stop(), a delivered request starts nothing and the watcher is released', async () => {
    const manifest = vi.fn<() => Promise<{ body: unknown; bytes: number; pending?: boolean }>>().mockRejectedValue(new Error('ECONNREFUSED'));
    handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile, watchRequests });
    await vi.advanceTimersByTimeAsync(0);
    const stale = deliver!;
    handle.stop();
    expect(deliver).toBeNull();
    stale();
    await vi.advanceTimersByTimeAsync(SLOW * 2);
    expect(manifest).toHaveBeenCalledTimes(1);
  });
});

describe('startSelfUpdateLoop — the request watcher (real timers)', () => {
  it('a request is answered well inside one clock tick', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-update-watch-'));
    const target = path.join(dir, 'agent.js');
    fs.writeFileSync(target, Buffer.from('OLD BYTES'));
    const requestFile = path.join(dir, 'requests', 'update');
    const manifest = vi.fn<() => Promise<{ body: unknown; bytes: number; pending?: boolean }>>().mockRejectedValue(new Error('ECONNREFUSED'));
    const handle = startSelfUpdateLoop(observerWith(manifest), { targetPath: target, pollIntervalMs: SLOW }, { requestFile });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(manifest).toHaveBeenCalledTimes(1);
      requestUpdateCheck(requestFile);
      const deadline = Date.now() + 5_000;
      while (manifest.mock.calls.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(manifest).toHaveBeenCalledTimes(2); // RELEASE_CLOCK_TICK_MS is 60 s: only the watcher is this fast
    } finally {
      handle.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
