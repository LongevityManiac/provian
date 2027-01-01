/**
 * Reads AI tools' sessions into the person's record and nothing else: no claim, no envelope.
 *
 * On a computer with no wallet it reads every session. Beside the full observer it reads only the sessions
 * of programs witnessed on another lane (described, OpenTelemetry or the model proxy), which the
 * session lane leaves alone. Each program keeps its one witness; this only counts.
 */
import fs from 'fs';
import path from 'path';
import { KNOWN_AI_TOOLS, aiToolsForStore } from '../observer/ai-tools';
import { ProviderSessionPlugin, storeNamedFor } from '../observer/plugins/transcript/ProviderSessionPlugin';
import { processLauncherPath, readLauncherRecord } from '../observer/plugins/process-lane/launcher';
import { ProgramWitnessRegistry, type ProgramLane } from '../observer/program-witness';
import { recorderConfigured, recorderDir } from './home';
import type { SessionActivity } from './session-activity';

/** How often it looks for new session records. It starts no program. */
const TICK_MS = 5_000;
/** Where the readers keep their place, in the recorder's folder: of every session, or of the programs on other lanes. */
export const ALL_SESSIONS_STATE = 'session-state.json', OTHER_LANES_STATE = 'other-lanes-state.json';

export interface SessionReader { stop(): Promise<void> }

export async function startSessionReader(opts: {
  activity: SessionActivity;
  otherLanes: boolean;
  /** Tests only. */
  tickMs?: number;
  log: (level: string, msg: string, extra?: Record<string, unknown>) => void;
}): Promise<SessionReader> {
  let plugin: ProviderSessionPlugin | null = null;
  const dir = recorderDir();
  const look = async (): Promise<void> => {
    if (plugin) { plugin.tick(null); return; }
    // The person can set the recorder up while the observer runs. Until then its folder is not made.
    if (!recorderConfigured(dir)) return;
    plugin = new ProviderSessionPlugin({ recordOnly: true, otherLanes: opts.otherLanes, activity: opts.activity, statePath: path.join(dir, opts.otherLanes ? OTHER_LANES_STATE : ALL_SESSIONS_STATE), log: opts.log });
    await plugin.start();
  };
  // A fault here (a folder that can't be written, a full disk) is logged once and tried again. It never reaches the observer.
  let lastFault = '';
  const guarded = async (step: () => Promise<void>): Promise<void> => {
    try { await step(); lastFault = ''; } catch (err) {
      // No reader, so no pass of its own says so.
      if (!plugin) opts.activity.passed(opts.otherLanes ? 'other_lanes' : 'all', { kept: false, read: 0, unreadable: 0 });
      const fault = (err as Error).message;
      if (fault !== lastFault) opts.log('warn', "recorder: AI tools' sessions are not read", { error: fault });
      lastFault = fault;
    }
  };
  await guarded(look);
  const timer = setInterval(() => { void guarded(look); }, opts.tickMs ?? TICK_MS);
  return { stop: async () => { clearInterval(timer); await guarded(async () => { await plugin?.stop(); }); } };
}

/** A program witnessed on this computer whose sessions the recorder can't count, because no session file it can read was found. */
export interface UncountedProgram { readonly program: string; readonly lane: ProgramLane | 'process' }

export function uncountedPrograms(dir: string = recorderDir()): UncountedProgram[] {
  const provian = path.dirname(dir);
  const labels = new Set<string>();
  for (const file of [path.join(dir, ALL_SESSIONS_STATE), path.join(dir, OTHER_LANES_STATE), path.join(provian, 'provider-session-state.json')]) {
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8')) as { files?: Record<string, { label?: string }>; tables?: Record<string, { label?: string }> };
      for (const f of [...Object.values(s.files ?? {}), ...Object.values(s.tables ?? {})]) if (typeof f.label === 'string') labels.add(f.label);
    } catch { /* not read yet */ }
  }
  let programs: ReturnType<ProgramWitnessRegistry['programs']> = [];
  try { programs = new ProgramWitnessRegistry(path.join(provian, 'program-witnesses.json')).programs(); } catch { /* none set up */ }
  const out: UncountedProgram[] = programs
    .filter((p) => !KNOWN_AI_TOOLS.some((t) => storeNamedFor(t.stores, [p.program, ...(p.processNames ?? [])].map((n) => n.toLowerCase())) && t.stores.some((s) => labels.has(s))))
    .map((p) => ({ program: p.program, lane: p.lane }));
  // An agent witnessed by the commands it runs has a launcher on record. It is counted only if it keeps sessions too.
  if (!programs.length && readLauncherRecord(path.join(provian, path.basename(processLauncherPath()))) && !aiToolsForStore([...labels]).length) out.push({ program: 'agent', lane: 'process' });
  return out;
}
