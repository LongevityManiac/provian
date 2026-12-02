import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs'; import os from 'os'; import path from 'path';
import { configureProgram, ProgramWitnessRegistry, type SessionDescription } from './program-witness';
import { TranscriptPlugin } from './plugins/transcript/TranscriptPlugin';
import { claimAgentLane, readAgentLaneRecord, moveAgentLaneToSessionFiles } from './agent-lane-claim';
import type { SessionLaneClaim } from './agent-lane-wiring';
import type { ProvianObserver } from './ProvianObserver';
import { liveAt } from './described-lane.test-support';

const stamp = 1791480000000, homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });
const observer = { log: () => {}, observerDeviceWitness: () => ({ type: 'observer_device', identity: 'agent-device', attestation_tier: 'software' }) } as unknown as ProvianObserver;
const row = (id: string, at: number, calls: number): string =>
  JSON.stringify({ kind: 'response', id, timestamp: at, calls: Array.from({ length: calls }, (_, i) => ({ id: `${id}-${i}`, name: 'Read' })), done: true }) + '\n';

function agentMachine() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'described-move-')); homes.push(h);
  const root = path.join(h, 'sessions'); fs.mkdirSync(root);
  const file = path.join(root, 'main.jsonl'); fs.writeFileSync(file, row('baseline', stamp - 1, 1));
  const spec: SessionDescription = { root, maxDepth: 0, suffix: '.jsonl', timestamp: 'timestamp', responseId: 'id', atomicResponses: true, responseParts: 'calls.*', rules: [{ kind: 'model_response', where: [{ path: 'kind', equals: 'response' }] }, { kind: 'tool_call', at: 'calls.*', name: 'name', id: 'id' }, { kind: 'turn_end', where: [{ path: 'done', equals: true }] }] };
  const registryFile = path.join(h, '.provian', 'program-witnesses.json');
  configureProgram({ program: 'agent-harness', processNames: ['agent-harness'], lane: 'transcript', session: spec }, registryFile, stamp);
  const claimFile = path.join(h, '.provian', 'agent-lane.json');
  return { h, file, claimFile, registry: new ProgramWitnessRegistry(registryFile) };
}
const lane = (claimFile: string, cutAt: number): SessionLaneClaim => ({
  record: () => readAgentLaneRecord(claimFile),
  claim: () => claimAgentLane('session_files', claimFile, () => cutAt),
  isAgentStore: () => false, // a described store is the agent's by its own description
  moveHere: () => moveAgentLaneToSessionFiles(claimFile, () => cutAt),
});
async function read(m: ReturnType<typeof agentMachine>, agentLane: SessionLaneClaim): Promise<TranscriptPlugin> {
  const p = new TranscriptPlugin({ home: m.h, registry: m.registry, now: () => stamp + 60_000, agentLane, ...liveAt(stamp, 'agent-harness') });
  await p.init(observer); await p.start(); return p;
}

describe('an agent\'s described session files', () => {
  it('move a machine the process lane holds to them at the first response recognized there; RED: that response and one begun before the cut never mint, later ones do', async () => {
    const m = agentMachine();
    expect(claimAgentLane('process', m.claimFile)).toBe(true);
    const cut = stamp + 10_000;
    fs.appendFileSync(m.file, row('r-moves', stamp + 1_000, 1));
    let p = await read(m, lane(m.claimFile, cut));
    expect(p.drainPEs()).toEqual([]);
    expect(readAgentLaneRecord(m.claimFile)).toEqual({ lane: 'session_files', cutMs: cut });
    expect(claimAgentLane('process', m.claimFile)).toBe(false);
    await p.stop();
    fs.appendFileSync(m.file, row('r-before', cut - 1, 2) + row('r-after', cut + 1, 3));
    p = await read(m, lane(m.claimFile, cut));
    const pes = p.drainPEs();
    expect(pes.map(pe => pe.metadata?.tool_count)).toEqual([3]);
  });

  it('take an unclaimed agent machine with no cut and mint at once; RED: a claim that cannot be read mints nothing', async () => {
    const m = agentMachine();
    fs.appendFileSync(m.file, row('r-first', stamp + 1_000, 2));
    const p = await read(m, lane(m.claimFile, stamp + 10_000));
    expect(p.drainPEs().map(pe => pe.metadata?.tool_count)).toEqual([2]);
    expect(readAgentLaneRecord(m.claimFile)).toEqual({ lane: 'session_files', cutMs: null });
    const n = agentMachine();
    fs.mkdirSync(path.dirname(n.claimFile), { recursive: true }); fs.writeFileSync(n.claimFile, 'not json');
    fs.appendFileSync(n.file, row('r-blocked', stamp + 1_000, 1));
    const q = await read(n, lane(n.claimFile, stamp + 10_000));
    expect(q.drainPEs()).toEqual([]);
  });
});
