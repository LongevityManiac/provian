/**
 * How the daemon wires the agent-machine lane claim (`agent-lane-claim.ts`) into its lanes.
 *
 * At start, a machine whose process lane already owns the agent is claimed for it, so an agent whose
 * session files are never recognized keeps the process lane. The session-file lanes (provider-format and
 * described) read the claim, take an unclaimed machine before they mint, and move a machine the process
 * lane holds to the session files the first time they recognize a tool-calling response there. The
 * process lane takes the claim before a command mints and is inert while the session files hold the
 * machine or the claim cannot be read.
 */
import { claimAgentLane, moveAgentLaneToSessionFiles, readAgentLaneRecord, type AgentLane, type AgentLaneRecord } from './agent-lane-claim';
import { processLaneOwnsFromDisk } from './plugins/transcript/ProviderSessionPlugin';

/** What a session-file lane sees of the claim. */
export interface SessionLaneClaim {
  /** The claim as it stands (lane and cut), 'unreadable', or null when none is held. */
  record(): AgentLaneRecord | 'unreadable' | null;
  /** Take an unclaimed machine for the session files. True when they hold it. */
  claim(): boolean;
  /** The session files are recognized: move the machine to them (once, cut now) if the process lane holds it. */
  moveHere(): AgentLaneRecord | null;
}

export interface AgentLaneWiring {
  readonly sessionLane: SessionLaneClaim;
  readonly processLane: { laneClaim(): boolean; otherLaneActive(): boolean };
}

export function wireAgentLane(input: {
  claimFile: string;
  launcherFile: string;
  registry: { programs(): readonly unknown[] };
  platform: NodeJS.Platform;
  warn?: (message: string, detail: Record<string, unknown>) => void;
  now?: () => number;
}): AgentLaneWiring {
  const now = input.now ?? Date.now;
  // A claim that cannot be written is reported once per lane, not on every attempt.
  const warned = new Set<AgentLane>();
  const onFailure = (lane: AgentLane) => (reason: string) => {
    if (warned.has(lane)) return;
    warned.add(lane);
    input.warn?.('agent lane claim could not be written', { lane, reason, file: input.claimFile });
  };
  if (processLaneOwnsFromDisk({ launcherFile: input.launcherFile, registry: input.registry, platform: input.platform })) {
    claimAgentLane('process', input.claimFile, now, onFailure('process'));
  }
  return {
    sessionLane: {
      record: () => readAgentLaneRecord(input.claimFile),
      claim: () => claimAgentLane('session_files', input.claimFile, now, onFailure('session_files')),
      moveHere: () => moveAgentLaneToSessionFiles(input.claimFile, now, onFailure('session_files')),
    },
    processLane: {
      laneClaim: () => claimAgentLane('process', input.claimFile, now, onFailure('process')),
      // Inert where a program is set up on another lane, or where the session files hold the machine.
      otherLaneActive: (): boolean => {
        try { if (input.registry.programs().length > 0) return true; } catch { /* unreadable: as the process lane reads it */ }
        const held = readAgentLaneRecord(input.claimFile);
        return held === 'unreadable' || (held !== null && held.lane === 'session_files');
      },
    },
  };
}
