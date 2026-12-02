/**
 * How the daemon wires the agent-machine lane claim (`agent-lane-claim.ts`) into its lanes.
 *
 * A machine whose process lane owns the agent (a template launcher, no program on another lane) is
 * claimed for it — at start, and again before a session-file lane would take an unclaimed machine — so
 * an agent whose session files are never recognized keeps the process lane. The session-file lanes
 * (provider-format and described) read the claim and move a machine the process lane holds to the
 * session files the first time they recognize the agent's own session files: a described store (the
 * agent described it), or a provider-format store whose location names the agent's launcher program (a store
 * another program writes, such as a CLI the agent runs as one of its commands, is not the agent's). The
 * process lane takes the claim before a command mints and is inert while the session files hold the
 * machine or the claim cannot be read.
 */
import { claimAgentLane, moveAgentLaneToSessionFiles, readAgentLaneRecord, type AgentLane, type AgentLaneRecord } from './agent-lane-claim';
import { processLaneOwnsFromDisk } from './plugins/transcript/ProviderSessionPlugin';
import { readLauncherRecord } from './plugins/process-lane/launcher';

/** What a session-file lane sees of the claim. */
export interface SessionLaneClaim {
  /** The claim as it stands (lane and cut), 'unreadable', or null when none is held. */
  record(): AgentLaneRecord | 'unreadable' | null;
  /** Take an unclaimed machine for the session files. True when they hold it. */
  claim(): boolean;
  /** Is a provider-format store at a location with these names (`storeNames`) the agent's own, named for its launcher program? */
  isAgentStore(storeNames: readonly string[]): boolean;
  /** The session files are recognized: move the machine to them (once, cut now) if the process lane holds it. */
  moveHere(): AgentLaneRecord | null;
  /** Is a process-lane launcher recorded on this machine (absent: taken as yes)? With none, no process lane competes for an unclaimed machine. */
  hasLauncher?(): boolean;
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
  /** The names the agent's launcher program goes by (the process lane's `launcherNames`). */
  launcherNames?: () => readonly string[];
}): AgentLaneWiring {
  const now = input.now ?? Date.now;
  // A claim that cannot be written is reported once per lane, not on every attempt.
  const warned = new Set<AgentLane>();
  const onFailure = (lane: AgentLane) => (reason: string) => {
    if (warned.has(lane)) return;
    warned.add(lane);
    input.warn?.('agent lane claim could not be written', { lane, reason, file: input.claimFile });
  };
  const processOwns = (): boolean => processLaneOwnsFromDisk({ launcherFile: input.launcherFile, registry: input.registry, platform: input.platform });
  if (processOwns()) claimAgentLane('process', input.claimFile, now, onFailure('process'));
  return {
    sessionLane: {
      record: () => readAgentLaneRecord(input.claimFile),
      // A launcher recorded since the daemon started: the process lane owns the machine first.
      claim: () => {
        if (readAgentLaneRecord(input.claimFile) === null && processOwns()) claimAgentLane('process', input.claimFile, now, onFailure('process'));
        return claimAgentLane('session_files', input.claimFile, now, onFailure('session_files'));
      },
      isAgentStore: (storeNames: readonly string[]): boolean => {
        let names: readonly string[] = [];
        try { names = input.launcherNames?.() ?? []; } catch { names = []; }
        return storeNames.some(label => names.some(n => n === label || n.startsWith(label + '-') || n.split('-')[0] === label));
      },
      moveHere: () => moveAgentLaneToSessionFiles(input.claimFile, now, onFailure('session_files')),
      hasLauncher: () => readLauncherRecord(input.launcherFile) !== null,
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
