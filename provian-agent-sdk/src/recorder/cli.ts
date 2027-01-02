/**
 * `provian recorder …`: the recorder's commands. Each prints one JSON object, like every other command.
 */
import os from 'os';
import { createInterface } from 'node:readline/promises';
import { RecorderConnections } from './connections';
import { dayStartMs, utcDay } from './home';
import { HOSTED_BUNDLE, cliCommand } from '../cli-command';
import { spawnSync } from '../quiet-child';
import {
  addRecorderProject, connectRecorder, disconnectRecorder, moveRecorderProject, recorderStatus,
  reportRecorderNow, shareRecorderActions, shareRecorderStatus, type RecorderOptions,
} from './index';
import { RecorderInputError } from './projects';

export const RECORDER_COMMANDS: ReadonlyArray<{ readonly usage: string; readonly summary: string }> = [
  { usage: 'recorder connect <app> --code <code>', summary: 'Connect this computer to an app with the one-time code it shows, and start recording. No wallet or Provian account is needed' },
  { usage: 'recorder project add <folder> --name "<project>" [--app <app>]', summary: 'Give a folder or repository to a project, for good. Its subfolders and worktrees count too' },
  { usage: 'recorder project list', summary: 'Your projects, their folders and the apps they are reported to' },
  { usage: 'recorder project move <folder> --to "<project>" [--app <app>]', summary: 'Give a folder to another project from now on, a new one if the name is new. Recorded work stays with the project it was recorded under' },
  { usage: 'recorder find [--app <app>] [--since YYYY-MM-DD] [--yes]', summary: 'Look for earlier AI work in this app’s projects and send it separately. Check progress with recorder status' },
  { usage: 'recorder status', summary: 'What is connected, what was last reported, and today\'s figures' },
  { usage: 'recorder report', summary: 'Send the connected apps what is new now (it also happens every few minutes)' },
  { usage: 'recorder share-actions <app> [--off]', summary: 'Let an app see each action of the AI tools on this computer: its type, tool, time and result. Never what it said or touched. --off stops it' },
  { usage: 'recorder share-status <app> [--name "<label>"] [--off]', summary: 'Let an app see, every five minutes, whether this computer is recording and which AI tools it misses. --name says what to call this computer. --off stops it' },
  { usage: 'recorder disconnect <app>', summary: 'Stop at once and delete that connection\'s key' },
  { usage: 'recorder prove', summary: 'Turn on proof: make your own wallet and start your Provenance Envelopes from that day' },
];

/** Where a person pairs this computer with their own wallet. */
export const PAIR_URL = 'https://provian.ai/pair';

export interface RecorderCliDeps extends RecorderOptions {
  readonly confirmFind?: (app: string) => Promise<boolean>;
  readonly env?: NodeJS.ProcessEnv;
  /** Make sure the observer runs and the commit hook is in place. Returns what it did, in words. */
  readonly ensureObserver?: () => Promise<{ running: boolean; detail: string }>;
  readonly observerRunning?: () => boolean;
  readonly openUrl?: (url: string) => boolean;
}

function need(value: string | undefined, usage: string): string {
  if (!value) throw new RecorderInputError(`Usage: provian ${usage}`);
  return value;
}

export async function runRecorderCommand(
  args: { readonly positionals: readonly string[]; readonly flags: Readonly<Record<string, string | boolean>> },
  deps: RecorderCliDeps = {},
): Promise<Record<string, unknown>> {
  const [command, a, b] = args.positionals;
  const flag = (name: string): string | undefined => { const v = args.flags[name]; return typeof v === 'string' && v ? v : undefined; };
  const usage = (start: string): string => RECORDER_COMMANDS.find((c) => c.usage.startsWith(start))!.usage;
  const env = deps.env ?? process.env;

  if (command === 'connect') {
    // The installer passes the code in the environment, so it never shows in the process list.
    const code = flag('code') ?? env.PROVIAN_RECORDER_CODE;
    const connection = await connectRecorder({ app: need(a, usage('recorder connect')), code: need(code, usage('recorder connect')) }, deps);
    const observer = await (deps.ensureObserver ?? ensureRecorderObserver)();
    const { projects } = recorderStatus(deps);
    return {
      connected: connection, observer,
      ...(connection.find?.allowed_from_app ? { find: 'This code lets the app ask this computer to look for earlier AI work in its projects when you press Find there.' } : {}),
      sends: 'AI time, hands-on time for apps that take it, sessions, AI tools and models, tokens, commits, files and lines changed, and how much you directed, for the projects you add',
      never_sends: 'prompts, code, commands, file names or conversations',
      ...(projects.length ? { projects } : { next: `Say which folder belongs to which project: ${cliCommand('recorder project add <folder> --name "<project>"')}` }),
    };
  }
  if (command === 'project') {
    if (a === 'list') return { projects: recorderStatus(deps).projects };
    if (a === 'add') {
      const app = flag('app');
      const project = addRecorderProject({ folder: need(b, usage('recorder project add')), name: need(flag('name'), usage('recorder project add')), ...(app ? { app } : {}) }, deps);
      // Added before any app was connected, a project is still recorded from now on.
      const observer = (deps.observerRunning ?? (await observerCheck()))() ? null : await (deps.ensureObserver ?? ensureRecorderObserver)();
      return { project, ...(observer ? { observer } : {}), reported: await reportRecorderNow(deps) };
    }
    if (a === 'move') {
      const app = flag('app');
      return { project: moveRecorderProject({ folder: need(b, usage('recorder project move')), to: need(flag('to'), usage('recorder project move')), ...(app ? { app } : {}) }, deps) };
    }
    throw new RecorderInputError(`Usage: provian ${usage('recorder project add')} | list | move`);
  }
  if (command === 'find') {
    const date = flag('since'), since = date ? dayStartMs(date) : 0;
    if (a || Object.keys(args.flags).some(k => !['app', 'since', 'yes'].includes(k))
      || (args.flags.app !== undefined && !flag('app'))
      || (args.flags.since !== undefined && (!date || !Number.isFinite(since) || utcDay(since) !== date))) {
      throw new RecorderInputError('Usage: provian ' + usage('recorder find'));
    }
    const connection = await new RecorderConnections(deps).find(flag('app'), since, async app => {
      if (args.flags.yes === true) return true;
      if (deps.confirmFind) return deps.confirmFind(app);
      if (!process.stdin.isTTY) throw new RecorderInputError('Run in a terminal to confirm or use --yes');
      const prompt = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await prompt.question(`Look for up to a year of earlier AI work in projects shared with ${app} and send that app the daily figures? Remember my yes for this command on this connection. [y/N] `);
        return /^(y|yes)$/i.test(answer.trim());
      } finally { prompt.close(); }
    });
    return { connection, next: 'The observer will look in the background. Check progress with provian recorder status.' };
  }
  if (command === 'status') return { ...recorderStatus(deps), observer_running: (deps.observerRunning ?? (await observerCheck()))() };
  if (command === 'report') return { reported: await reportRecorderNow(deps) };
  if (command === 'share-actions') {
    const on = args.flags.off === undefined;
    const connection = shareRecorderActions(need(a, usage('recorder share-actions')), on, deps);
    return {
      connection,
      ...(on ? { sends: 'each action of the AI tools on this computer from now on: its type, tool, time and result', never_sends: 'what it was asked, the command, the file or the output' } : { stopped: true }),
    };
  }
  if (command === 'share-status') {
    const on = args.flags.off === undefined;
    if (args.flags.name !== undefined && (!on || !flag('name'))) throw new RecorderInputError(`Usage: provian ${usage('recorder share-status')}`);
    const r = await shareRecorderStatus(need(a, usage('recorder share-status')), on, { ...(flag('name') ? { name: flag('name') } : {}) }, deps);
    return {
      ...r,
      ...(on ? {
        sends: 'every five minutes while the recorder runs: whether it is recording and since when, the AI tools it found and whether it can read them, how many actions were dropped and records it could not read, its version, the name you give this computer, and the public host name of this computer\'s own agent if it published one',
        never_sends: 'prompts, code, commands, file names or conversations',
      } : { stopped: true }),
    };
  }
  if (command === 'disconnect') {
    const r = await disconnectRecorder(need(a, usage('recorder disconnect')), deps);
    return { disconnected: r.app, app_told: r.app_told, note: 'Nothing more is sent to it and its key is deleted. Your own record stays on this computer.' };
  }
  if (command === 'prove') {
    const { proof_since_ms: since } = recorderStatus(deps);
    if (since !== null) return { proof_since_ms: since, note: 'Proof is already on here. Work since then has Provenance Envelopes. Earlier work stays recorded, not proven.' };
    return {
      open: PAIR_URL, opened: (deps.openUrl ?? openUrl)(PAIR_URL),
      steps: [
        'Install the Provian app on your phone. It makes your own wallet.',
        `Open ${PAIR_URL} on this computer, scan the code with the app and confirm.`,
        'Run the line the page gives you, here. It registers this computer to your wallet.',
      ],
      note: 'Your Provenance Envelopes start that day. Work recorded before it stays recorded and is never shown as proven. Your projects and apps stay connected.',
    };
  }
  return { commands: RECORDER_COMMANDS.map((c) => ({ usage: `provian ${c.usage}`, summary: c.summary })) };
}

async function observerCheck(): Promise<() => boolean> {
  const { isObserverRunning } = await import('../observer/service.js');
  return () => isObserverRunning() !== null;
}

/** Start the observer (as a service that comes back by itself) and put the commit hook in place. */
async function ensureRecorderObserver(): Promise<{ running: boolean; detail: string }> {
  if (!HOSTED_BUNDLE) return { running: (await observerCheck())(), detail: 'Start the observer to record: install it with the line the app shows' };
  const { ensureInstallerNodeAvailable } = await import('../observer/node-runtime-heal.js');
  const { installService, isObserverRunning, restartService } = await import('../observer/service.js');
  const { installGlobal } = await import('../hook-install.js');
  const { loadCredentials } = await import('../scripts/credentials.js');
  const { OTLP_DEFAULT_PORT } = await import('../observer/plugins/OTelPlugin.js');
  const { requestUpdateCheck } = await import('../observer/self-update-io.js');
  return startRecorderObserver({ ensureNode: ensureInstallerNodeAvailable, installHook: installGlobal, installService, restartService, isObserverRunning, loadCredentials, requestUpdateCheck, otlpPort: OTLP_DEFAULT_PORT });
}

export interface ObserverStart {
  readonly ensureNode: () => Promise<unknown>;
  readonly installHook: () => unknown;
  readonly installService: (o: { env: Record<string, string> }) => { notes?: readonly string[] };
  readonly restartService: (o: { env: Record<string, string> }) => { notes?: readonly string[] };
  readonly isObserverRunning: () => number | null;
  readonly loadCredentials: () => { ownerType?: string } | null;
  readonly requestUpdateCheck: () => unknown;
  readonly otlpPort: number;
}

/** An agent's own computer is the same as a person's here, except that its observer also takes the agent's OpenTelemetry. */
export async function startRecorderObserver(io: ObserverStart): Promise<{ running: boolean; detail: string }> {
  const { ensureNode, installHook, installService, restartService, isObserverRunning, loadCredentials, requestUpdateCheck, otlpPort } = io;
  const notes: string[] = [];
  try { installHook(); } catch (err) { notes.push(`commits are not counted yet: the git hook could not be installed (${(err as Error).message})`); }
  try {
    await ensureNode();
    const running = isObserverRunning() !== null;
    if (running && !process.env.PROVIAN_BUNDLE_PATH) requestUpdateCheck();
    else {
      // The installer just replaced the program a running observer was started from.
      const agent = loadCredentials()?.ownerType === 'agent';
      const env: Record<string, string> = agent ? { OTEL_EXPORTER_OTLP_ENDPOINT: `http://localhost:${otlpPort}` } : {};
      const result = running ? restartService({ env }) : installService({ env });
      notes.push(...(result.notes ?? []));
      for (let i = 0; i < 20 && isObserverRunning() === null; i++) await new Promise((r) => setTimeout(r, 500));
    }
  } catch (err) { notes.push(`the observer could not be started (${(err as Error).message})`); }
  const up = isObserverRunning() !== null;
  return { running: up, detail: [up ? 'recording' : `not running yet; start it with ${cliCommand('observe --if-not-running')}`, ...notes].join('. ') };
}

function openUrl(url: string): boolean {
  const p = os.platform();
  const [file, args] = p === 'darwin' ? ['open', [url]] : p === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  if (p === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  try { return spawnSync(file as string, args as string[], { stdio: 'ignore', timeout: 10_000 }).status === 0; } catch { return false; }
}
