import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { wireAgentLane } from './agent-lane-wiring';
import { readAgentLane } from './agent-lane-claim';
import { launcherNames } from './plugins/process-lane/ProcessLanePlugin';

function machine(mode: 'template' | 'direct' | null) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-lane-wiring-'));
  const launcherFile = path.join(d, 'process-launcher.json');
  if (mode) fs.writeFileSync(launcherFile, JSON.stringify({ schema: 'provian.process-launcher.v2', fingerprint: 'a'.repeat(64), mode, template: mode === 'template' ? ['b'.repeat(64)] : [] }));
  return { claimFile: path.join(d, 'agent-lane.json'), launcherFile };
}
const none = { programs: () => [] };

describe('the daemon\'s agent-lane wiring', () => {
  it('an agent already on the process lane is claimed for it at start; RED: its session files mint nothing until they are recognized', () => {
    const m = machine('template');
    const w = wireAgentLane({ ...m, registry: none, platform: 'linux' });
    expect(readAgentLane(m.claimFile)).toBe('process');
    expect(w.sessionLane.record()).toEqual({ lane: 'process', cutMs: null });
    expect(w.sessionLane.claim()).toBe(false);
    expect(w.processLane.otherLaneActive()).toBe(false);
    expect(w.processLane.laneClaim()).toBe(true);
  });

  it('once its session files are recognized the agent moves to them at a single cut; RED: the process lane is then inert and mints nothing, even across a restart', () => {
    const m = machine('template');
    const w = wireAgentLane({ ...m, registry: none, platform: 'linux', now: () => 7_000 });
    expect(w.sessionLane.moveHere()).toEqual({ lane: 'session_files', cutMs: 7_000 });
    expect(w.processLane.laneClaim()).toBe(false);
    expect(w.processLane.otherLaneActive()).toBe(true);
    // The daemon restarts: the process lane still owns the machine by its files, but the move stands.
    const again = wireAgentLane({ ...m, registry: none, platform: 'linux', now: () => 9_000 });
    expect(again.sessionLane.record()).toEqual({ lane: 'session_files', cutMs: 7_000 });
    expect(again.processLane.laneClaim()).toBe(false);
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

  it('a claim that cannot be written is reported once per lane; RED: never on every attempt', () => {
    const m = machine('direct');
    const dirOf = path.dirname(m.claimFile);
    fs.chmodSync(dirOf, 0o500);
    const warnings: Array<Record<string, unknown>> = [];
    try {
      const w = wireAgentLane({ ...m, registry: none, platform: 'linux', warn: (_m, d) => warnings.push(d) });
      for (let i = 0; i < 5; i++) { w.sessionLane.claim(); w.sessionLane.moveHere(); w.processLane.laneClaim(); }
    } finally { fs.chmodSync(dirOf, 0o700); }
    expect(warnings.map(w => w.lane).sort()).toEqual(['process', 'session_files']);
  });

  it('a store is the agent\'s own when it is named for the agent\'s launcher program; RED: a store another program writes, or any store while no launcher is known, is not', () => {
    const m = machine('template');
    let names: readonly string[] = [];
    const w = wireAgentLane({ ...m, registry: none, platform: 'linux', launcherNames: () => names });
    expect(w.sessionLane.isAgentStore(['claude', 'projects'])).toBe(false); // no launcher found yet
    names = launcherNames({ comm: 'claude', exe: '/home/agent/.local/share/claude/versions/2.1.0/claude', argv: ['claude', '--dangerously-skip-permissions'] });
    expect(w.sessionLane.isAgentStore(['claude', 'projects'])).toBe(true);
    expect(w.sessionLane.isAgentStore(['config', 'claude', 'projects'])).toBe(true); // ~/.config/claude/projects
    expect(w.sessionLane.isAgentStore(['codex', 'sessions'])).toBe(false);
    names = launcherNames({ comm: 'node', exe: '/usr/bin/node', argv: ['node', '/usr/lib/node_modules/openclaw/openclaw.mjs', 'gateway'] });
    expect(names).toEqual(['openclaw']);
    expect(w.sessionLane.isAgentStore(['openclaw', 'agents'])).toBe(true);
    // Flags and subcommands never name the program; runtimes and shells are too generic to.
    expect(launcherNames({ comm: 'bash', exe: '/bin/bash', argv: ['bash', '-c', 'run'] })).toEqual([]);
    expect(launcherNames({ comm: 'bash', exe: '/bin/bash', argv: ['bash', '--rcfile=/etc/agent/claude'] })).toEqual([]);
    names = launcherNames({ comm: 'hermes', argv: ['/opt/hermes-agent/bin/hermes-agent'] });
    expect(w.sessionLane.isAgentStore(['local', 'share', 'hermes'])).toBe(true);
  });

  it('a launcher recorded after the daemon started still holds the machine for the process lane first; RED: a session store does not take it', () => {
    const m = machine(null);
    const w = wireAgentLane({ ...m, registry: none, platform: 'linux' });
    expect(readAgentLane(m.claimFile)).toBeNull();
    fs.writeFileSync(m.launcherFile, JSON.stringify({ schema: 'provian.process-launcher.v2', fingerprint: 'a'.repeat(64), mode: 'template', template: ['b'.repeat(64)] }));
    expect(w.sessionLane.claim()).toBe(false);
    expect(readAgentLane(m.claimFile)).toBe('process');
  });
});

