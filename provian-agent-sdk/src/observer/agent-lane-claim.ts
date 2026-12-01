/**
 * The one lane an agent's own machine mints through: its session files or its process lane.
 *
 * The two lanes count different things (a model response; a command) and share no identity, so no time
 * or byte boundary between them can be exact. Instead the first of them to mint on an agent's machine
 * claims the machine, durably and exclusively, and the other never mints there: one program, one lane,
 * fixed when it first mints. A machine whose process lane was already the agent's lane is claimed for
 * it when the daemon starts, so an existing agent keeps its lane.
 *
 * The claim is a small file written with an exclusive create. A claim that cannot be read is treated as
 * held by neither lane: nothing mints until it is fixed (unknown = block).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

export type AgentLane = 'process' | 'session_files';
const LANES: readonly AgentLane[] = ['process', 'session_files'];

export const agentLanePath = (home = os.homedir()): string => path.join(home, '.provian', 'agent-lane.json');

/** The lane holding the claim, 'unreadable' for a damaged claim, or null when none is held. */
export function readAgentLane(file = agentLanePath()): AgentLane | 'unreadable' | null {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'unreadable';
  }
  try {
    const lane = (JSON.parse(raw) as { lane?: unknown }).lane;
    return typeof lane === 'string' && (LANES as readonly string[]).includes(lane) ? lane as AgentLane : 'unreadable';
  } catch { return 'unreadable'; }
}

/** Claim the machine for `lane`. True when `lane` holds it (claimed now or before); false when the other
 *  lane holds it or the claim cannot be read. */
export function claimAgentLane(lane: AgentLane, file = agentLanePath(), now: () => number = Date.now, onFailure?: (reason: string) => void): boolean {
  const held = readAgentLane(file);
  if (held !== null) return held === lane;
  // Written whole to a private file, then linked into place: the link is atomic and fails when a claim
  // exists, so a reader never sees a half-written claim and two claimants never both win.
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify({ lane, claimed_at_ms: now() }) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, file); } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw err;
      // A filesystem that refuses hard links: an exclusive create is still exclusive.
      const out = fs.openSync(file, 'wx', 0o600);
      try { fs.writeFileSync(out, JSON.stringify({ lane, claimed_at_ms: now() }) + '\n'); fs.fsyncSync(out); } finally { fs.closeSync(out); }
    }
    return true;
  } catch (err) {
    // Another process claimed it first: whichever lane that is holds it.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return readAgentLane(file) === lane;
    onFailure?.(err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* not created */ }
  }
}
