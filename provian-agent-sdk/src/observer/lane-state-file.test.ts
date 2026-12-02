/**
 * A session lane's state file: real changes are written and synced at once; a pass that moved only
 * its read times and program sightings is written at most every LANE_STATE_PASS_SAVE_MS.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { LaneStateFile, LANE_STATE_PASS_SAVE_MS } from './program-witness';

describe('LaneStateFile', () => {
  const setup = () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lane-state-')), 'state.json');
    let clock = 1_000_000;
    const f = new LaneStateFile(file, ['lastReadMs', 'sightings'], () => clock);
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    return { f, read, file, tick: (ms: number) => { clock += ms; } };
  };

  it('an idle pass (only read times and sightings moved) is written at most every interval', () => {
    const { f, read, tick } = setup();
    f.save({ offsets: { a: 10 }, lastReadMs: 1, sightings: { ranges: [[0, 1]] } });
    tick(1_000);
    f.savePass({ offsets: { a: 10 }, lastReadMs: 2, sightings: { ranges: [[0, 2]] } });
    expect(read().lastReadMs).toBe(1);
    tick(LANE_STATE_PASS_SAVE_MS);
    f.savePass({ offsets: { a: 10 }, lastReadMs: 3, sightings: { ranges: [[0, 3]] } });
    expect(read()).toEqual({ offsets: { a: 10 }, lastReadMs: 3, sightings: { ranges: [[0, 3]] } });
  });

  it('RED: a pass that moved anything else is written at once', () => {
    const { f, read, tick } = setup();
    f.save({ offsets: { a: 10 }, lastReadMs: 1 });
    tick(10);
    f.savePass({ offsets: { a: 20 }, lastReadMs: 2 });
    expect(read()).toEqual({ offsets: { a: 20 }, lastReadMs: 2 });
    tick(10);
    f.savePass({ offsets: { a: 20 }, pending: { k: 1 }, lastReadMs: 3 });
    expect(read().pending).toEqual({ k: 1 });
  });

  it('save() always writes, whatever changed', () => {
    const { f, read, tick } = setup();
    f.save({ lastReadMs: 1 });
    tick(1);
    f.save({ lastReadMs: 2 });
    expect(read().lastReadMs).toBe(2);
  });
});
