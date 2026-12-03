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
  const io: SelfUpdateIO = {
    fetchManifest: () => fetchers.fetchManifest(),
    fetchBundle: () => fetchers.fetchBundle(),
    // Judged against the current signed release only: any validly signed release is newer than nothing,
    // and bytes already in place count only when they ARE that release's bytes.
    readCurrent: () => { try { return fs.readFileSync(target); } catch { return null; } },
    readVersion: () => 0,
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
 * not from the hosted bundle: such an install moves onto the hosted bundle at its next repair or
 * setup, and the running daemon says so.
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
 * once per daemon start, at most once an hour, never on a timer, and starts no window.
 */
export async function moveToHostedBundle(deps: {
  fetchers: ReleaseFetchers;
  nodeBin?: string;
  target?: string;
  marker?: string;
  now?: () => number;
  startRepair?: (nodeBin: string, bundle: string) => void;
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
  const bundle = await installHostedBundle(deps.fetchers, { target });
  if (bundle.status === 'failed') {
    log(`[observer] hosted runtime not installed (${bundle.reason}); this package install keeps running and tries again at its next start`);
    return 'failed';
  }
  try { fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, String(now()), 'utf8'); } catch { /* best effort */ }
  const nodeBin = deps.nodeBin ?? process.execPath;
  const start = deps.startRepair ?? ((node: string, file: string) => {
    void import('../quiet-child.js').then(({ spawn }) => {
      const child = spawn(node, [file, 'repair'], { detached: true, stdio: 'ignore', cwd: path.dirname(file), env: { ...process.env, PROVIAN_BUNDLE_PATH: file } });
      child.unref();
    });
  });
  try {
    start(nodeBin, target);
  } catch (err) {
    log(`[observer] could not start the move to the hosted runtime: ${(err as Error).message}`);
    return 'failed';
  }
  log(`[observer] this install runs from a package; moving it onto the self-updating runtime at ${target}`);
  return 'repair_started';
}
