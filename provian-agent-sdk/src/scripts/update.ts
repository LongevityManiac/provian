/**
 * update — `provian update`: check for a newer signed release now and move the observer onto it.
 *
 * The observer updates itself (a check when it starts, then at least every 6 hours). This command
 * is for the moment someone asks for the update now. It changes nothing but the observer runtime
 * in `~/.provian`: no wallet, no credentials, no PE.
 *
 * A running observer is asked to do the update itself, so the release is applied and handed over
 * to exactly as on its own schedule (signature and hash checked, work in hand submitted first).
 * With no observer running, the release is installed here and runs at the next start.
 */
import { verifyReleaseManifest, type SelfUpdateOutcome } from '../observer/self-update';

export interface UpdateDeps {
  /** False for a package install (npm / npx), which cannot replace itself. */
  readonly hostedBundle: boolean;
  /** PROVIAN_SELF_UPDATE=0 on this machine. */
  readonly optedOut: boolean;
  readonly fetchManifest: () => Promise<{ body: unknown; bytes: number; pending?: boolean }>;
  /** The release this machine has recorded (0 when none). */
  readonly readVersion: () => number;
  readonly observerRunning: () => boolean;
  /** Leave the request the running observer answers. */
  readonly requestCheck: () => void;
  /** Install the release here (no observer running): verify, replace the runtime, record the release. */
  readonly applyHere: () => Promise<SelfUpdateOutcome>;
  readonly sleep: (ms: number) => Promise<void>;
  /** How to type a verb on this install (`provian observe …`). */
  readonly command: (verb: string) => string;
  /** How long to wait for the observer to take the release (default 90 s). */
  readonly waitMs?: number;
  readonly publicKeyHex?: string;
}

export interface UpdateResult {
  readonly exitCode: number;
  readonly lines: string[];
}

export const UPDATE_WAIT_MS = 90_000;
const POLL_MS = 1_000;

export async function runUpdate(deps: UpdateDeps): Promise<UpdateResult> {
  if (!deps.hostedBundle) {
    return { exitCode: 1, lines: ['This install runs from the npm package, which cannot update itself.', `Move it onto the self-updating runtime: ${deps.command('repair')}`] };
  }
  const current = deps.readVersion();
  let fetched: { body: unknown; bytes: number; pending?: boolean };
  try {
    fetched = await deps.fetchManifest();
  } catch (err) {
    return { exitCode: 1, lines: [`Could not read the release channel (${(err as Error).message}). Nothing was changed.`] };
  }
  if (fetched.pending === true) {
    return { exitCode: 1, lines: ['A new release is being published right now. Run this again in a minute. Nothing was changed.'] };
  }
  const verdict = deps.publicKeyHex === undefined
    ? verifyReleaseManifest(fetched.body, current)
    : verifyReleaseManifest(fetched.body, current, deps.publicKeyHex);
  const startLine = `The observer is not running. Start it: ${deps.command('observe --if-not-running')}`;
  if (!verdict.accepted) {
    if (verdict.reason === 'not_newer') {
      const lines = [`Already on the latest release (${current}).`];
      if (!deps.observerRunning()) lines.push(startLine);
      return { exitCode: 0, lines };
    }
    return { exitCode: 1, lines: [`The release on offer was refused (${verdict.reason ?? 'invalid_manifest'}). Nothing was changed.`] };
  }
  const target = verdict.version ?? verdict.manifest?.version ?? 0;
  if (deps.optedOut) {
    return { exitCode: 1, lines: [`Release ${target} is available, but self-update is turned off on this machine (PROVIAN_SELF_UPDATE=0). Nothing was changed.`] };
  }

  if (deps.observerRunning()) {
    try {
      deps.requestCheck();
    } catch (err) {
      return { exitCode: 1, lines: [`Could not leave the update request for the observer (${(err as Error).message}). Nothing was changed.`] };
    }
    const waitMs = deps.waitMs ?? UPDATE_WAIT_MS;
    for (let waited = 0; waited < waitMs; waited += POLL_MS) {
      await deps.sleep(POLL_MS);
      if (deps.readVersion() < target) continue;
      // The observer hands over to the new release right after recording it; give it a moment.
      for (let i = 0; i < 20 && !deps.observerRunning(); i += 1) await deps.sleep(POLL_MS);
      return deps.observerRunning()
        ? { exitCode: 0, lines: [`Updated from release ${current} to release ${target}. The observer is running on it.`] }
        : { exitCode: 1, lines: [`Release ${target} is installed, but the observer did not come back. Start it: ${deps.command('observe --if-not-running')}`] };
    }
    return {
      exitCode: 1,
      lines: [
        `Asked the observer to move to release ${target}, but it has not done so after ${Math.round(waitMs / 1000)} seconds.`,
        `It also checks by itself at least every 6 hours. ${deps.command('doctor')} shows its state.`,
      ],
    };
  }

  const outcome = await deps.applyHere();
  if (outcome.status === 'applied' || outcome.status === 'already_current') {
    return { exitCode: 0, lines: [`Release ${target} is installed${current > 0 ? ` (was ${current})` : ''}.`, startLine] };
  }
  const why = 'reason' in outcome && typeof outcome.reason === 'string' ? outcome.reason : outcome.status;
  return { exitCode: 1, lines: [`Release ${target} was not installed (${why}). Nothing was changed.`] };
}

export async function runUpdateCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { cliCommand, HOSTED_BUNDLE } = await import('../cli-command.js');
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`\nUsage: ${cliCommand('update')}\n\nChecks for a newer signed release now and moves the observer onto it. The observer also updates itself, at least every 6 hours. Nothing but the observer runtime changes: no wallet, no credentials, no PE.\n`);
    return 0;
  }
  const { relayReleaseFetchers } = await import('../observer/hosted-runtime.js');
  const { buildSelfUpdateIO, requestUpdateCheck } = await import('../observer/self-update-io.js');
  const { runSelfUpdateOnce, selfUpdateOptedOut, selfUpdateEntryFor, resolveSelfUpdateConfig, SELF_UPDATE_ENABLE_ENV } = await import('../observer/self-update.js');
  const { isObserverRunning } = await import('../observer/service.js');
  const { loadCredentials } = await import('./credentials.js');
  const { DEFAULT_RELAY_URL } = await import('../installed-agent.js');
  let relayUrl = process.env.PROVIAN_RELAY_URL || DEFAULT_RELAY_URL;
  try { relayUrl = loadCredentials()?.relayUrl || relayUrl; } catch { /* no credentials: the default relay */ }
  const fetchers = await relayReleaseFetchers(relayUrl);
  // The same file the observer replaces when it updates itself.
  const target = resolveSelfUpdateConfig(process.env, selfUpdateEntryFor(HOSTED_BUNDLE, process.argv[1]))?.targetPath ?? process.argv[1];
  const io = buildSelfUpdateIO({
    fetchManifest: fetchers.fetchManifest,
    fetchBundle: fetchers.fetchBundle,
    targetPath: target,
    log: () => undefined,
    // This process is the command, not the observer: the release runs at the observer's next start.
    reExec: () => undefined,
  });
  const result = await runUpdate({
    hostedBundle: HOSTED_BUNDLE,
    optedOut: selfUpdateOptedOut(process.env[SELF_UPDATE_ENABLE_ENV]),
    fetchManifest: fetchers.fetchManifest,
    readVersion: io.readVersion,
    observerRunning: () => isObserverRunning() !== null,
    requestCheck: () => requestUpdateCheck(),
    applyHere: () => runSelfUpdateOnce(io),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    command: cliCommand,
  });
  for (const line of result.lines) console.log(line);
  return result.exitCode;
}
