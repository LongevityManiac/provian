/**
 * The one lane an agent's own machine mints through: its session files or its process lane.
 *
 * The two lanes count different things (a model response; a command) and share no identity, so they
 * never both mint on one machine. The claim names the lane that does:
 *
 * - On a machine nothing has claimed, the first of the two lanes to mint claims it.
 * - The session files are an agent's lane whenever the observer recognizes them: they carry the model
 *   and token counts its work records. A machine the process lane holds moves to its session files once,
 *   the first time the observer recognizes a tool-calling response in them, at a single cut: the
 *   process lane mints no command after the cut, and the session files mint only responses that begin
 *   at or after it. A response or command in flight at the cut may go unminted; nothing mints twice.
 * - The move is one way. The session files never hand a machine back to the process lane, so an agent
 *   whose session files are never recognized simply stays on the process lane.
 *
 * The claim is a small file. A first claim is written with an exclusive create; the move replaces the
 * file whole with a rename. A claim that cannot be read is held by neither lane: nothing mints until it
 * is fixed (unknown = block). A read that fails for a moment (a busy or interrupted filesystem call) is
 * tried again at once; a lane that still cannot read it pauses (reads and mints nothing, and keeps
 * where it had read to) for AGENT_LANE_UNREADABLE_GRACE_MS before it stands down.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

export type AgentLane = 'process' | 'session_files';
const LANES: readonly AgentLane[] = ['process', 'session_files'];

/** The claim as recorded: its lane and, for a machine moved from the process lane, the cut. */
export interface AgentLaneRecord {
  readonly lane: AgentLane;
  /** When the machine moved from the process lane to its session files; null for a first claim. */
  readonly cutMs: number | null;
}

export const agentLanePath = (home = os.homedir()): string => path.join(home, '.provian', 'agent-lane.json');

/** How long a session-file lane pauses on a claim it cannot read before it stands down (forgets where
 *  it had read to and reads on only from when the claim reads again). */
export const AGENT_LANE_UNREADABLE_GRACE_MS = 60_000;
/** Filesystem errors that say "try again", not "this claim is damaged". */
const TRANSIENT_READ_ERRORS = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'EMFILE', 'ENFILE', 'EIO', 'ETIMEDOUT']);

/** The claim, 'unreadable' for a damaged claim, or null when none is held. */
export function readAgentLaneRecord(file = agentLanePath()): AgentLaneRecord | 'unreadable' | null {
  let raw = '';
  for (let attempt = 0; ; attempt++) {
    try { raw = fs.readFileSync(file, 'utf8'); break; } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      if (attempt < 2 && code !== undefined && TRANSIENT_READ_ERRORS.has(code)) continue;
      return 'unreadable';
    }
  }
  try {
    const parsed = JSON.parse(raw) as { lane?: unknown; cut_ms?: unknown };
    const lane = parsed.lane;
    if (typeof lane !== 'string' || !(LANES as readonly string[]).includes(lane)) return 'unreadable';
    const cut = parsed.cut_ms;
    if (cut === undefined || cut === null) return { lane: lane as AgentLane, cutMs: null };
    // A cut belongs only to the session files, and must be a time: anything else is a damaged claim.
    if (lane !== 'session_files' || typeof cut !== 'number' || !Number.isFinite(cut) || cut <= 0) return 'unreadable';
    return { lane, cutMs: cut };
  } catch { return 'unreadable'; }
}

/** The lane holding the claim, 'unreadable' for a damaged claim, or null when none is held. */
export function readAgentLane(file = agentLanePath()): AgentLane | 'unreadable' | null {
  const rec = readAgentLaneRecord(file);
  return rec === null || rec === 'unreadable' ? rec : rec.lane;
}

/** Claim the machine for `lane`. True when `lane` holds it (claimed now or before); false when the other
 *  lane holds it or the claim cannot be read. */
export function claimAgentLane(lane: AgentLane, file = agentLanePath(), now: () => number = Date.now, onFailure?: (reason: string) => void): boolean {
  const held = readAgentLane(file);
  if (held !== null) return held === lane;
  // Written whole to a private file, then linked into place: the link is atomic and fails when a claim
  // exists, so a reader never sees a half-written claim and two claimants never both win.
  const tmp = tmpBeside(file);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeWhole(tmp, { lane, claimed_at_ms: now() });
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
    try { fs.unlinkSync(tmp); } catch { /* not created, or renamed into place */ }
  }
}

/**
 * The session files are this agent's lane: move a machine the process lane holds to them, once, with
 * the cut at `now()`; take an unclaimed machine for them (no cut). Returns the claim the session files
 * now hold, or null when they do not hold it (the claim cannot be read, or cannot be written).
 */
export function moveAgentLaneToSessionFiles(file = agentLanePath(), now: () => number = Date.now, onFailure?: (reason: string) => void): AgentLaneRecord | null {
  const held = readAgentLaneRecord(file);
  if (held === 'unreadable') return null;
  if (held === null) {
    if (!claimAgentLane('session_files', file, now, onFailure)) return null;
    const rec = readAgentLaneRecord(file);
    return rec !== null && rec !== 'unreadable' && rec.lane === 'session_files' ? rec : null;
  }
  if (held.lane === 'session_files') return held;
  // Held by the process lane: replace the claim whole. A rename over the old file is atomic, so a reader
  // sees the process lane's claim or the session files' — never neither, never half of one.
  const cutMs = now();
  const tmp = tmpBeside(file);
  try {
    writeWhole(tmp, { lane: 'session_files', claimed_at_ms: cutMs, cut_ms: cutMs, moved_from: 'process' });
    fs.renameSync(tmp, file);
  } catch (err) {
    onFailure?.(err instanceof Error ? err.message : String(err));
    try { fs.unlinkSync(tmp); } catch { /* not created */ }
    return null;
  }
  const rec = readAgentLaneRecord(file);
  return rec !== null && rec !== 'unreadable' && rec.lane === 'session_files' && rec.cutMs === cutMs ? rec : null;
}

function tmpBeside(file: string): string {
  return `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
}

function writeWhole(file: string, body: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(body) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
