/**
 * How the daemon wires the agent-machine lane claim (`agent-lane-claim.ts`) into its two lanes.
 *
 * At start, a machine whose process lane already owns the agent is claimed for it, so an existing
 * process-lane agent keeps its lane. The session-file lane gets a claim to take before it mints and the
 * claim's holder to stand down by; the process lane gets a claim to take before a command mints and is
 * inert while the session files hold the machine or the claim cannot be read.
 */
import { claimAgentLane, readAgentLane, type AgentLane } from './agent-lane-claim';
import { processLaneOwnsFromDisk } from './plugins/transcript/ProviderSessionPlugin';

export interface AgentLaneWiring {
  readonly sessionLane: { claim(): boolean; held(): AgentLane | 'unreadable' | null };
  readonly processLane: { laneClaim(): boolean; otherLaneActive(): boolean };
}

export function wireAgentLane(input: {
  claimFile: string;
  launcherFile: string;
  registry: { programs(): readonly unknown[] };
  platform: NodeJS.Platform;
  warn?: (message: string, detail: Record<string, unknown>) => void;
}): AgentLaneWiring {
  // A claim that cannot be written is reported once per lane, not on every attempt.
  const warned = new Set<AgentLane>();
  const onFailure = (lane: AgentLane) => (reason: string) => {
    if (warned.has(lane)) return;
    warned.add(lane);
    input.warn?.('agent lane claim could not be written', { lane, reason, file: input.claimFile });
  };
  if (processLaneOwnsFromDisk({ launcherFile: input.launcherFile, registry: input.registry, platform: input.platform })) {
    claimAgentLane('process', input.claimFile, Date.now, onFailure('process'));
  }
  return {
    sessionLane: { claim: () => claimAgentLane('session_files', input.claimFile, Date.now, onFailure('session_files')), held: () => readAgentLane(input.claimFile) },
    processLane: {
      laneClaim: () => claimAgentLane('process', input.claimFile, Date.now, onFailure('process')),
      // Inert where a program is set up on another lane, or where the session files hold the machine.
      otherLaneActive: (): boolean => {
        try { if (input.registry.programs().length > 0) return true; } catch { /* unreadable: as the process lane reads it */ }
        const held = readAgentLane(input.claimFile);
        return held === 'session_files' || held === 'unreadable';
      },
    },
  };
}
