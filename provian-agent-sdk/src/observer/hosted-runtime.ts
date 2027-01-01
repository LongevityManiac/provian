/**
 * hosted-runtime — a package install (npm, or `npx` running out of npm's cache) gets the same
 * self-updating runtime as the hosted install: the single-file bundle at `~/.provian/agent.js`.
 *
 * A package entry cannot update itself (writing the bundle over a package script and re-running it
 * runs the bundle's onboarding, not the observer), and an `npx` entry lives in npm's cache, which
 * `npm cache clean` or npx's own eviction removes — leaving the service restarting a missing file.
 * So the service is never pointed there: setup and repair first put the signed bundle in
 * `~/.provian`, and `resolveRuntimeTarget` then prefers it, so the service runs the bundle and the
 * bundle's own self-update keeps it current.
 *
 * The bytes come from the same signed release channel the daemon's self-update reads, through the
 * same fail-closed pipeline (`runSelfUpdateOnce`): a manifest signed by the pinned release key, and a
 * bundle whose length and SHA-256 are exactly what that manifest names. Nothing else is ever written.
 */
import * as fs from 'fs';
import * as path from 'path';
import { HOSTED_BUNDLE } from './runtime-install';
import { runSelfUpdateOnce, RELEASE_PUBLIC_KEY, type SelfUpdateIO } from './self-update';
import { atomicReplaceFile, RELEASE_VERSION_FILE } from './self-update-io';

export interface ReleaseFetchers {
  fetchManifest(): Promise<{ body: unknown; bytes: number; pending?: boolean }>;
  fetchBundle(): Promise<Buffer>;
}

export type HostedBundleOutcome =
  | { status: 'present' }
  | { status: 'verified'; version: number }
  | { status: 'installed'; version: number }
  | { status: 'failed'; reason: string };

/**
 * Put the signed bundle at `target` (default `~/.provian/agent.js`) when it is not there yet.
 * Never throws; a bundle already present is left to its own self-update.
 */
export async function installHostedBundle(
  fetchers: ReleaseFetchers,
  opts: {
    target?: string; versionFile?: string; publicKeyHex?: string; nodeVersion?: string;
    log?: (level: string, msg: string, extra?: Record<string, unknown>) => void;
    /** Also check a bundle already at `target` against the current signed release, replacing it
     *  with the verified bytes when it differs (repair). Without it a present bundle is left alone. */
    verifyExisting?: boolean;
  } = {},
): Promise<HostedBundleOutcome> {
  const target = opts.target ?? HOSTED_BUNDLE;
  const versionFile = opts.versionFile ?? RELEASE_VERSION_FILE;
  if (!opts.verifyExisting && fs.existsSync(target)) return { status: 'present' };
  // An installation can need the SAME signed version again (missing or damaged
  // file). Reject anything earlier than the last release accepted here.
  let minimum = 0;
  try {
    const text = fs.readFileSync(versionFile, 'utf8').trim();
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
      return { status: 'failed', reason: 'invalid_release_version' };
    }
    minimum = Number(text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { status: 'failed', reason: 'unreadable_release_version' };
  }
  const io: SelfUpdateIO = {
    fetchManifest: () => fetchers.fetchManifest(),
    fetchBundle: () => fetchers.fetchBundle(),
    readCurrent: () => { try { return fs.readFileSync(target); } catch { return null; } },
    // runSelfUpdateOnce uses a strict greater-than comparison.
    readVersion: () => Math.max(0, minimum - 1),
    applyBytes: (bytes) => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      atomicReplaceFile(target, bytes);
    },
    writeVersion: (v) => {
      try {
        fs.mkdirSync(path.dirname(versionFile), { recursive: true });
        fs.writeFileSync(versionFile, String(v), 'utf8');
      } catch { /* the bundle's own self-update re-checks against its bytes */ }
    },
    reExec: () => undefined,
    log: opts.log ?? (() => undefined),
    nodeVersion: opts.nodeVersion ?? process.version,
  };
  let outcome;
  try {
    outcome = await runSelfUpdateOnce(io, opts.publicKeyHex ?? RELEASE_PUBLIC_KEY);
  } catch (err) {
    return { status: 'failed', reason: (err as Error).message };
  }
  if (outcome.status === 'applied' && fs.existsSync(target)) return { status: 'installed', version: outcome.version };
  if (outcome.status === 'already_current' && fs.existsSync(target)) return { status: 'verified', version: outcome.version };
  return { status: 'failed', reason: 'reason' in outcome ? String(outcome.reason) : outcome.status };
}

/** The release channel of a relay (public, unauthenticated: its integrity is the release signature). */
export async function relayReleaseFetchers(relayUrl: string): Promise<ReleaseFetchers> {
  const { ProvianClient } = await import('../ProvianClient.js');
  const client = new ProvianClient({ relayUrl });
  return {
    fetchManifest: () => client.fetchReleaseManifest(),
    fetchBundle: () => client.fetchReleaseBundle(),
  };
}

/**
 * True when the observer was started from a package script (an npm install or npm's npx cache),
 * not from the hosted bundle: such an install moves onto the hosted bundle automatically while
 * the package daemon is running.
 */
export function runsFromPackage(entry: string | undefined, hostedBundle: boolean): boolean {
  if (hostedBundle || !entry) return false;
  return /[\\/]dist[\\/]scripts[\\/][^\\/]+\.js$/.test(entry);
}

/** True when the entry lives in npm's npx cache (`~/.npm/_npx/<hash>/...`, `%LocalAppData%\npm-cache\_npx\...`). */
export function runsFromNpxCache(entry: string | undefined): boolean {
  return !!entry && /[\\/]_npx[\\/]/.test(entry);
}

/** When the daemon last handed a package install over to the hosted bundle (one attempt an hour at most). */
export const HOSTED_MOVE_MARKER = path.join(path.dirname(HOSTED_BUNDLE), '.hosted-move-at');
const HOSTED_MOVE_RETRY_MS = 60 * 60 * 1000;

export type HostedMoveOutcome = HostedBundleOutcome['status'] | 'repair_started' | 'recently_tried';

/**
 * A daemon started from a package script moves the machine onto the hosted bundle: the signed bundle
 * is put in `~/.provian` (verified as above), then the bundle's own `repair` runs, detached in its
 * own session, and re-points the service and the git hook at the bundle (reloading the service
 * stops this daemon; the service then starts the bundle, which updates itself from then on). It runs
 * without a window. A failed handoff is retried, with repair launches at most once an hour.
 */
export async function moveToHostedBundle(deps: {
  fetchers: ReleaseFetchers;
  nodeBin?: string;
  target?: string;
  marker?: string;
  now?: () => number;
  startRepair?: (nodeBin: string, bundle: string) => void | Promise<void>;
  versionFile?: string;
  publicKeyHex?: string;
  log?: (line: string) => void;
}): Promise<HostedMoveOutcome> {
  const now = deps.now ?? Date.now;
  const marker = deps.marker ?? HOSTED_MOVE_MARKER;
  const target = deps.target ?? HOSTED_BUNDLE;
  const log = deps.log ?? ((line: string) => console.log(line));
  try {
    const last = Number(fs.readFileSync(marker, 'utf8').trim());
    if (Number.isFinite(last) && now() - last >= 0 && now() - last < HOSTED_MOVE_RETRY_MS) return 'recently_tried';
  } catch { /* never tried */ }
  const bundle = await installHostedBundle(deps.fetchers, { target, verifyExisting: true, versionFile: deps.versionFile, publicKeyHex: deps.publicKeyHex });
  if (bundle.status === 'failed') {
    log(`[observer] hosted runtime not installed (${bundle.reason}); this package install keeps running and tries again automatically`);
    return 'failed';
  }
  try { fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, String(now()), 'utf8'); } catch { /* best effort */ }
  const nodeBin = deps.nodeBin ?? process.execPath;
  const start = deps.startRepair ?? (async (node: string, file: string) => {
    const { spawn } = await import('../quiet-child.js');
    await new Promise<void>((resolve, reject) => {
      const child = spawn(node, [file, 'repair'], { detached: true, stdio: 'ignore', cwd: path.dirname(file), env: { ...process.env, PROVIAN_BUNDLE_PATH: file, PROVIAN_MOVE_PARENT: String(process.pid) } });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('repair did not complete')));
      child.unref();
    });
  });
  try {
    await start(nodeBin, target);
  } catch (err) {
    log(`[observer] could not complete the move to the hosted runtime: ${(err as Error).message}`);
    return 'failed';
  }
  log(`[observer] this install runs from a package; moving it onto the self-updating runtime at ${target}`);
  return 'repair_started';
}

/** Only the package daemon needs this. No periodic process probes, overlapping attempts
 * or further work after the service replaces this process. A successful repair command
 * alone does not establish that the supervisor actually restarted the service. */
export function startHostedMoveLoop(deps: Parameters<typeof moveToHostedBundle>[0]): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 60_000;
  const attempt = async () => {
    const result = await moveToHostedBundle(deps).catch(() => 'failed');
    if (stopped) return;
    // Even a clean exit can leave the package daemon running on an unchanged service.
    if (result === 'repair_started') delay = HOSTED_MOVE_RETRY_MS;
    timer = setTimeout(attempt, delay);
    timer.unref();
    delay = Math.min(delay * 2, HOSTED_MOVE_RETRY_MS);
  };
  void attempt();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
