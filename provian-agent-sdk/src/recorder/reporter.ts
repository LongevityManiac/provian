/**
 * The observer's side of the recorder: the sink its session lane writes to, and a slow loop that sends
 * each connected app what is new. The loop reads a few file sizes when nothing happened, and starts no
 * program.
 */
import { ActivityLedger } from './activity-ledger';
import { RecorderConnections, type RecorderNet } from './connections';
import { recorderConfigured, recorderDir } from './home';
import { noteProof } from './proof';
import { ProjectStore } from './projects';
import { SessionActivity } from './session-activity';

export const REPORT_INTERVAL_MS = 5 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;

export interface RecorderRuntime {
  readonly activity: SessionActivity;
  /** One pass over the connected apps. */
  sendDue(): Promise<void>;
  start(): void;
  stop(): void;
}

export function createRecorder(opts: {
  /** Whether this observer makes Provenance Envelopes (this computer is registered). */
  proof: boolean;
  dir?: string; now?: () => number; net?: RecorderNet; log?: (line: string) => void;
}): RecorderRuntime {
  const dir = opts.dir ?? recorderDir();
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => console.log(line));
  const ledger = new ActivityLedger(dir, now), projects = new ProjectStore(dir, now);
  const connections = new RecorderConnections({ dir, now, ledger, projects, ...(opts.net ? { net: opts.net } : {}) });
  let setUp = { at: -Infinity, on: false };
  // A person can set the recorder up while the observer runs.
  const enabled = (): boolean => {
    if (now() - setUp.at > 5_000) {
      const on = recorderConfigured(dir);
      if (on && !setUp.on) noteProof(opts.proof, dir, now());
      setUp = { at: now(), on };
    }
    return setUp.on;
  };
  const activity = new SessionActivity({
    ledger, projects, now, enabled,
    wantsActions: () => connections.wantsActions(),
    onActions: (rows) => connections.queueActions(rows),
  });
  const waiting = new Map<string, { until: number; wait: number }>();
  let timer: NodeJS.Timeout | null = null, running = false;
  const sendDue = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      // Inside the try: noting that proof is on writes a file, and a folder that can't be written must not stop the observer.
      if (!enabled()) return;
      for (const app of connections.apps()) {
        const w = waiting.get(app);
        if (w && now() < w.until) continue;
        const r = await connections.send(app);
        if (r.status === 'failed') {
          const wait = Math.min(RETRY_MAX_MS, (w?.wait ?? REPORT_INTERVAL_MS / 2) * 2);
          waiting.set(app, { until: now() + wait, wait });
          log(`[observer] recorder: ${r.detail ?? 'a report was not taken'}; trying again in ${Math.round(wait / 60_000)} minutes`);
        } else waiting.delete(app);
        if (r.status === 'ended' && r.detail) log(`[observer] recorder: ${r.detail}`);
      }
    } catch (err) { log(`[observer] recorder: ${(err as Error).message}`); } finally { running = false; }
  };
  return {
    activity, sendDue,
    start: () => {
      if (timer) return;
      void sendDue();
      timer = setInterval(() => { void sendDue(); }, REPORT_INTERVAL_MS);
      timer.unref();
    },
    stop: () => { if (timer) clearInterval(timer); timer = null; },
  };
}
