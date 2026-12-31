/** A recorder folder that can't be written (made by `sudo`, or a full disk) costs the person their figures, never the observer. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecorder } from './reporter';
import { startSessionReader } from './session-reader';

let home: string, dir: string;
const unhandled = vi.fn();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-unwritable-'));
  dir = path.join(home, '.provian', 'recorder');
  fs.mkdirSync(dir, { recursive: true });
  // A folder sits where each file would go, so writing fails for any user, root included.
  for (const f of ['proof.jsonl', 'session-state.json', 'other-lanes-state.json']) fs.mkdirSync(path.join(dir, f));
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
  unhandled.mockClear();
  process.on('unhandledRejection', unhandled);
});
afterEach(() => { process.off('unhandledRejection', unhandled); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });
const settle = () => new Promise((r) => { setTimeout(r, 60); });

describe('a recorder folder that cannot be written', () => {
  it('never rejects out of the report loop', async () => {
    const lines: string[] = [];
    const recorder = createRecorder({ proof: true, dir, log: (l) => lines.push(l) });
    await expect(recorder.sendDue()).resolves.toBeUndefined();
    recorder.start(); await settle(); recorder.stop();
    expect(unhandled).not.toHaveBeenCalled();
    expect(lines.length).toBeGreaterThan(0);
  });

  it.each([true, false])('never rejects out of the session reader, its timer or its stop (other lanes %s)', async (otherLanes) => {
    const activity = createRecorder({ proof: true, dir, log: () => {} }).activity;
    const log = vi.fn();
    const reader = await startSessionReader({ activity, otherLanes, tickMs: 5, log });
    await settle();
    await expect(reader.stop()).resolves.toBeUndefined();
    expect(unhandled).not.toHaveBeenCalled();
    // The same fault is logged once, not on every look.
    expect(log.mock.calls.filter((c) => c[0] === 'warn').length).toBeLessThanOrEqual(3);
    expect(log).toHaveBeenCalled();
  });
});
