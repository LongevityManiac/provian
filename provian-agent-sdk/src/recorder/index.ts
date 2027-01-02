/**
 * The recorder: a person's own record of the work done on their computer, sent as figures to the apps
 * they connect. Docs: docs/RECORDER.md. The `provian recorder` command and the SDK run these functions.
 */
import { projectActs } from './acts';
import { recorderMeasures as measuresFrom, ActivityLedger, localFigures, type ReportFigures, type RecorderMeasures } from './activity-ledger';
import { RecorderConnections, type ConnectionView, type RecorderNet } from './connections';
import { dayStartMs, recorderConfigured, recorderDir, utcDay } from './home';
import { proofSince } from './proof';
import { type Project } from './projects';
import { requestWatchRefresh, watchIssues, type WatchIssue } from './save-watcher';
import { uncountedPrograms, type UncountedProgram } from './session-reader';

export interface RecorderOptions {
  /** Where the recorder keeps its files (default `~/.provian/recorder`). */
  readonly dir?: string;
  readonly now?: () => number;
  readonly net?: RecorderNet;
}

export interface RecorderReportOutcome { readonly app: string; readonly status: 'sent' | 'paused' | 'nothing_new' | 'ended' | 'busy' | 'failed'; readonly detail?: string }

/** Connect this computer to an app, with the one-time code the app shows. */
export function connectRecorder(input: { app: string; code: string }, opts: RecorderOptions = {}): Promise<ConnectionView> {
  return new RecorderConnections(opts).connect(input.app, input.code);
}

/** End a connection now. Its key is deleted first, then the app is told. */
export function disconnectRecorder(app: string, opts: RecorderOptions = {}): Promise<{ app: string; app_told: boolean }> {
  return new RecorderConnections(opts).disconnect(app);
}

/** Let an app see each action of the AI tools here from now on (type, tool, time and result), or stop. */
export function shareRecorderActions(app: string, on: boolean, opts: RecorderOptions = {}): ConnectionView {
  return new RecorderConnections(opts).shareActions(app, on);
}

/** Let an app see, every five minutes, whether this computer is recording and what it misses, or stop. `name` is what you call this computer. */
export function shareRecorderStatus(app: string, on: boolean, input: { name?: string } = {}, opts: RecorderOptions = {}): Promise<{ connection: ConnectionView; app_told?: boolean }> {
  return new RecorderConnections(opts).shareStatus(app, on, input.name);
}

/** Send every connected app what it has not had yet. */
export async function reportRecorderNow(opts: RecorderOptions = {}): Promise<RecorderReportOutcome[]> {
  const c = new RecorderConnections(opts);
  requestWatchRefresh(opts.dir ?? recorderDir());
  const out: RecorderReportOutcome[] = [];
  for (const app of c.apps()) out.push(await c.send(app));
  return out;
}

/** Give a folder to a project, for good. `app` names the connected app that gets it; it can be left out while one is connected. */
export function addRecorderProject(input: { folder: string; name: string; app?: string }, opts: RecorderOptions = {}): Project {
  const c = new RecorderConnections(opts);
  return c.projects.add(input.folder, input.name, c.appsForProject(input.app));
}

/** Every project, with the folders that belong to it. */
export function recorderProjects(opts: RecorderOptions = {}): Array<{ project_ref: string; name: string; paths: string[] }> {
  return new RecorderConnections(opts).projects.list().map((p) => ({ project_ref: p.ref, name: p.name, paths: p.folders.map((f) => f.path) }));
}

/**
 * The ids of the Provenance Envelopes made on this computer for a project's work. Work done before its
 * folder was assigned, or before proof was on, has none here and is never added later.
 */
export function recorderProjectActs(input: { projectRef: string; fromMs?: number; toMs?: number }, opts: RecorderOptions = {}): string[] {
  return projectActs(input, opts.dir);
}

/** From now on this folder's work belongs to another project, made when the name is new. What was recorded stays where it was recorded. */
export function moveRecorderProject(input: { folder: string; to: string; app?: string }, opts: RecorderOptions = {}): Project {
  const c = new RecorderConnections(opts);
  return c.projects.move(input.folder, input.to, () => c.appsForProject(input.app));
}

/** The recorded figures for a project (or everything here) between two moments, ready for a receipt's `measure` line. */
export function recorderMeasures(input: { projectRef?: string; fromMs: number; toMs: number }, opts: RecorderOptions = {}): RecorderMeasures {
  return measuresFrom(input, new ActivityLedger(opts.dir, opts.now));
}

export interface RecorderStatus {
  readonly set_up: boolean;
  /** When this computer started making Provenance Envelopes, or null. Work before it is recorded, never proven. */
  readonly proof_since_ms: number | null;
  readonly apps: readonly ConnectionView[];
  readonly projects: readonly Project[];
  /** Today's figures (UTC) for everything here, projects or not. */
  readonly today: ReportFigures;
  readonly hands_on_not_counted?: readonly WatchIssue[];
  /** Programs at work here whose sessions are not in any figure: no session file the recorder can read was found for them. Their commits are. */
  readonly sessions_not_counted: readonly UncountedProgram[];
}

export function recorderStatus(opts: RecorderOptions = {}): RecorderStatus {
  const dir = opts.dir ?? recorderDir(), now = (opts.now ?? Date.now)();
  const c = new RecorderConnections(opts);
  const issues = watchIssues(dir);
  return {
    set_up: recorderConfigured(dir), proof_since_ms: proofSince(dir), apps: c.list(), projects: c.projects.list(),
    today: localFigures(c.ledger, dayStartMs(utcDay(now)), now),
    ...(issues.length ? { hands_on_not_counted: issues } : {}),
    sessions_not_counted: uncountedPrograms(dir),
  };
}

export type { ConnectionView, Project, RecorderMeasures, RecorderNet };
