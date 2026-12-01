import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { wireAgentLane } from './agent-lane-wiring';
import { readAgentLane } from './agent-lane-claim';

function machine(mode: 'template' | 'direct' | null) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-lane-wiring-'));
  const launcherFile = path.join(d, 'process-launcher.json');
  if (mode) fs.writeFileSync(launcherFile, JSON.stringify({ schema: 'provian.process-launcher.v2', fingerprint: 'a'.repeat(64), mode, template: mode === 'template' ? ['b'.repeat(64)] : [] }));
  return { claimFile: path.join(d, 'agent-lane.json'), launcherFile };
}
const none = { programs: () => [] };

describe('the daemon\'s agent-lane wiring', () => {
  it('an agent already on the process lane is claimed for it at start; RED: its session files then never mint', () => {
    const m = machine('template');
    const w = wireAgentLane({ ...m, registry: none, platform: 'linux' });
    expect(readAgentLane(m.claimFile)).toBe('process');
    expect(w.sessionLane.held()).toBe('process');
    expect(w.sessionLane.claim()).toBe(false);
    expect(w.processLane.otherLaneActive()).toBe(false);
    expect(w.processLane.laneClaim()).toBe(true);
  });

  it('with no process-lane agent the first lane to mint holds the machine; RED: the process lane is then inert and mints nothing', () => {
    const m = machine('direct');
    const w = wireAgentLane({ ...m, registry: none, platform: 'linux' });
    expect(readAgentLane(m.claimFile)).toBeNull();
    expect(w.sessionLane.claim()).toBe(true);
    expect(w.processLane.otherLaneActive()).toBe(true);
    expect(w.processLane.laneClaim()).toBe(false);
  });

  it('RED: a claim that cannot be read keeps both lanes from minting', () => {
    const m = machine(null);
    fs.writeFileSync(m.claimFile, 'not json');
    const w = wireAgentLane({ ...m, registry: none, platform: 'linux' });
    expect(w.processLane.otherLaneActive()).toBe(true);
    expect(w.sessionLane.claim()).toBe(false);
    expect(w.processLane.laneClaim()).toBe(false);
  });
});
