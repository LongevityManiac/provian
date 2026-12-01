import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { claimAgentLane, readAgentLane } from './agent-lane-claim';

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
});
