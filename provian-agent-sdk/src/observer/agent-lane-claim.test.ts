import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { claimAgentLane, readAgentLane, readAgentLaneRecord, moveAgentLaneToSessionFiles } from './agent-lane-claim';

const fresh = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pv-agent-lane-')), 'agent-lane.json');

describe('the agent-machine lane claim', () => {
  it('the first lane to claim holds it for good; RED: the other lane never does', () => {
    const file = fresh();
    expect(readAgentLane(file)).toBeNull();
    expect(claimAgentLane('session_files', file)).toBe(true);
    expect(claimAgentLane('session_files', file)).toBe(true);
    expect(claimAgentLane('process', file)).toBe(false);
    expect(readAgentLane(file)).toBe('session_files');
    const other = fresh();
    expect(claimAgentLane('process', other)).toBe(true);
    expect(claimAgentLane('session_files', other)).toBe(false);
  });

  it('RED: a claim that cannot be read is held by neither lane (unknown = block)', () => {
    const file = fresh();
    fs.writeFileSync(file, '{"lane":"something-else"}');
    expect(readAgentLane(file)).toBe('unreadable');
    expect(claimAgentLane('process', file)).toBe(false);
    expect(claimAgentLane('session_files', file)).toBe(false);
    fs.writeFileSync(file, '');
    expect(claimAgentLane('session_files', file)).toBe(false);
  });

  it('leaves no temporary file behind and writes a private file', () => {
    const file = fresh();
    claimAgentLane('process', file);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['agent-lane.json']);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('on a filesystem that refuses hard links it claims with an exclusive create; RED: a claim that cannot be written is reported', () => {
    const file = fresh();
    const link = vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); });
    try {
      expect(claimAgentLane('session_files', file)).toBe(true);
      expect(readAgentLane(file)).toBe('session_files');
      expect(claimAgentLane('process', file)).toBe(false);
    } finally { link.mockRestore(); }
    const readOnly = path.dirname(fresh());
    fs.chmodSync(readOnly, 0o500);
    const reasons: string[] = [];
    try {
      expect(claimAgentLane('process', path.join(readOnly, 'agent-lane.json'), Date.now, r => reasons.push(r))).toBe(false);
    } finally { fs.chmodSync(readOnly, 0o700); }
    expect(reasons.length).toBe(1);
  });

  it('a machine the process lane holds moves to its session files once, with the cut; RED: the process lane never takes it back', () => {
    const file = fresh();
    expect(claimAgentLane('process', file)).toBe(true);
    expect(moveAgentLaneToSessionFiles(file, () => 1_000)).toEqual({ lane: 'session_files', cutMs: 1_000 });
    expect(readAgentLaneRecord(file)).toEqual({ lane: 'session_files', cutMs: 1_000 });
    // A second move keeps the first cut.
    expect(moveAgentLaneToSessionFiles(file, () => 2_000)).toEqual({ lane: 'session_files', cutMs: 1_000 });
    expect(claimAgentLane('process', file)).toBe(false);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['agent-lane.json']);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // An unclaimed machine is taken with no cut.
    const other = fresh();
    expect(moveAgentLaneToSessionFiles(other, () => 3_000)).toEqual({ lane: 'session_files', cutMs: null });
  });

  it('RED: a claim that cannot be read is never moved, and a cut on the process lane or a cut that is not a time is a damaged claim', () => {
    const file = fresh();
    fs.writeFileSync(file, 'not json');
    expect(moveAgentLaneToSessionFiles(file, () => 1_000)).toBeNull();
    expect(fs.readFileSync(file, 'utf8')).toBe('not json');
    fs.writeFileSync(file, JSON.stringify({ lane: 'process', cut_ms: 5 }));
    expect(readAgentLaneRecord(file)).toBe('unreadable');
    fs.writeFileSync(file, JSON.stringify({ lane: 'session_files', cut_ms: 'soon' }));
    expect(readAgentLaneRecord(file)).toBe('unreadable');
    expect(claimAgentLane('process', file)).toBe(false);
  });

  it('RED: a move that cannot be written leaves the process lane holding the machine and is reported', () => {
    const file = fresh();
    expect(claimAgentLane('process', file)).toBe(true);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('read-only file system'), { code: 'EROFS' }); });
    const reasons: string[] = [];
    try {
      expect(moveAgentLaneToSessionFiles(file, () => 1_000, r => reasons.push(r))).toBeNull();
    } finally { rename.mockRestore(); }
    expect(readAgentLane(file)).toBe('process');
    expect(reasons).toHaveLength(1);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['agent-lane.json']);
  });
});
