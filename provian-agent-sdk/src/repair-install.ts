/**
 * repair-install — the restore verb for a device whose Provian install broke
 * while its IDENTITY stayed intact.
 *
 * The Atlas Mac mini is the motivating case, and it is not exotic: the wallet,
 * keystore, device credentials and session were all perfectly fine; what died
 * was the runnable artifact the launchd plist and the git hook pointed at. The
 * agent had a valid identity and no way to use it.
 *
 * Re-running onboarding is the WRONG remedy for that — it mints a new wallet
 * and orphans the agent's PE chain. What is needed is narrower: re-point the
 * long-lived hooks at an artifact that exists, and say plainly whether they now
 * resolve. That is all this does. It never touches credentials, never creates a
 * wallet, never submits a PE.
 */

import { checkBakedTargets, extractScriptPaths, resolveRuntimeTarget, realProbe, HOSTED_BUNDLE, type RuntimeProbe } from './observer/runtime-install';
import { installHostedBundle, type ReleaseFetchers } from './observer/hosted-runtime';
import { ensureInstallerNodeAvailable, resolveStoreCapableNodeBin } from './observer/node-runtime-heal';
import { enableOpenClawOtel } from './harness-otel-config';
import { removeGrokHooks, type GrokHookRemoval } from './grok-home';
import * as fs from 'fs';
import * as path from 'path';
import { homedir } from 'os';

export interface RepairOutcome {
  /** Set when repair stopped before changing anything: the hosted runtime could not be verified. */
  refused?: string;
  runtimeKind: 'bundle' | 'package';
  runtimeRoot: string;
  serviceMethod: string;
  hookPath: string | null;
  hookAction: string | null;
  /** Baked paths that still do not resolve AFTER the repair. Empty = healthy. */
  stillBroken: string[];
  /** Whether the harness's own OTel exporter was switched on by this run. */
  otelExporter: 'enabled' | 'already_enabled' | 'unavailable';
  /** The RETIRED Grok Build hook file (`~/.grok/hooks/provian.json`,): removed when Provian's. */
  grokHooks: GrokHookRemoval;
  notes: string[];
}

export interface RepairDeps {
  installService: (o: { env?: Record<string, string>; entrypoint?: { command: string; args: string[] } }) => { method: string };
  installGlobalHook: () => { hookPath: string; action: string; merged: string[] };
  otlpPort: number;
  execPath?: string;
  /** Retired Grok hook-file removal (injectable for tests). Default: the real removal. */
  removeGrokHooks?: () => GrokHookRemoval;
  /**
   * A repair run from the npm package (`npx @provian/agent-sdk@latest repair`): the release channel
   * that supplies the signed hosted bundle. When the installed service points at a package script
   * (npm, npx's cache) or a file that no longer exists, or no bundle is in place yet, the bundle at
   * `target` (default `~/.provian/agent.js`) is installed or checked against the current signed
   * release first, and the service and hook are pointed at it. Verification that fails or cannot be
   * done changes nothing and is reported.
   */
  hostedBundle?: { fetchers: () => Promise<ReleaseFetchers>; target?: string; publicKeyHex?: string; versionFile?: string };
  /** The installed artifacts to read (tests); default `installedArtifactPaths()`. */
  artifacts?: string[];
  /** Filesystem probe (tests). */
  probe?: RuntimeProbe;
  /** OpenClaw OTel enablement (injectable for tests). */
  enableOtel?: typeof enableOpenClawOtel;
  /**
   * Restarts the observer service on the entrypoint just installed (`restartService` in service.ts).
   * Called only when the repair re-pointed the service, so the daemon that was running (an npm or npx
   * package, say) is replaced by the new target; installing alone leaves a running systemd unit or
   * Windows task on its old process.
   */
  restartService?: (o: { env?: Record<string, string>; entrypoint?: { command: string; args: string[] } }) => { method: string };
  /** The service definitions whose change means the service was re-pointed (tests); default the launchd
   *  plist, the systemd unit and the Windows task definition. */
  serviceArtifacts?: string[];
  /**
   * The command line of the observer running now, found through its pidfile and verified to be the
   * observer (`isObserverRunning` in service.ts: never a match on a process name); null when none runs.
   * Under cron or no supervisor at all (no systemd user manager: containers, WSL) a re-pointed crontab
   * line leaves an old package daemon running, so one found here is replaced (see `restartService`).
   */
  runningObserverCommand?: () => string | null;
  /** A package daemon initiated this repair and is still the verified observer. */
  packageParentRunning?: () => boolean;
}

/** Only a repair launched by the still-running observer should force a restart
 * of an unchanged service. Consume the marker before starting any children. */
export function takePackageParentCheck(
  observer: () => number | null,
  env: NodeJS.ProcessEnv = process.env,
  parent: () => number = () => process.ppid,
): () => boolean {
  const marker = env.PROVIAN_MOVE_PARENT;
  delete env.PROVIAN_MOVE_PARENT;
  return () => {
    const pid = parent();
    return pid > 1 && marker === String(pid) && observer() === pid;
  };
}

/** True when an observer command line runs a package script (npm, or npx's cache), not the hosted bundle. */
export function runsPackageObserver(command: string | null): boolean {
  if (!command) return false;
  return command.split(/[\0\s]+/).some((a) => /[\\/]dist[\\/]scripts[\\/]start-observer\.js$/.test(a) || /[\\/]bin[\\/]observe$/.test(a));
}

/**
 * The verified running observer's command line on Linux, by its pidfile (`isObserved` checks the pid
 * is alive, not a zombie, and is the observer). Null elsewhere, or when none runs.
 */
export function linuxObserverCommand(isObserved: () => number | null, read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): string | null {
  if (process.platform !== 'linux') return null;
  const pid = isObserved();
  if (!pid) return null;
  try { return read(`/proc/${pid}/cmdline`); } catch { return null; }
}

/** The files that define the observer service on each platform. */
export function serviceArtifactPaths(home: string = homedir()): string[] {
  return [
    path.join(home, 'Library', 'LaunchAgents', 'ai.provian.observer.plist'),
    path.join(home, '.config', 'systemd', 'user', 'provian-observer.service'),
    path.join(home, '.provian', 'observer-task.xml'),
  ];
}

function readAll(files: readonly string[]): string {
  return files.map((f) => { try { return fs.readFileSync(f, 'utf-8'); } catch { return '\0absent'; } }).join('\0\0');
}

/**
 * Whether the installed service and hook need the hosted bundle: one of their baked paths is a
 * package script (an npm install, or npm's npx cache) or no longer exists, or nothing is baked at all.
 */
export function bakedNeedsHostedBundle(baked: readonly string[], probe: RuntimeProbe = realProbe): boolean {
  if (baked.length === 0) return true;
  return baked.some((p) => /[\\/]dist[\\/]scripts[\\/][^\\/]+\.js$/.test(p) || !probe.exists(p));
}

/** The artifacts whose baked paths decide whether this machine can capture. */
export function installedArtifactPaths(home: string = homedir()): string[] {
  return [
    path.join(home, 'Library', 'LaunchAgents', 'ai.provian.observer.plist'),
    path.join(home, '.config', 'systemd', 'user', 'provian-observer.service'),
    path.join(home, '.provian', 'hooks', 'post-commit'),
  ];
}

export function readBakedPaths(
  artifacts: string[],
  read: (p: string) => string | null = (p) => { try { return fs.readFileSync(p, 'utf-8'); } catch { return null; } },
): string[] {
  const out = new Set<string>();
  for (const a of artifacts) {
    const content = read(a);
    if (content === null) continue;
    for (const p of extractScriptPaths(content)) out.add(p);
  }
  return [...out];
}

/**
 * Re-bake the service and the global git hook against a real runtime artifact,
 * then VERIFY. The verification is the point: a repair that reports success
 * without re-reading what it wrote is the same class of mistake as the original
 * install, which also believed it had succeeded.
 */
export async function repairInstall(deps: RepairDeps): Promise<RepairOutcome> {
  const notes: string[] = [];
  const probe = deps.probe ?? realProbe;
  const artifacts = deps.artifacts ?? installedArtifactPaths();
  let bundlePath = process.env.PROVIAN_BUNDLE_PATH;
  if (deps.hostedBundle) {
    const hostedTarget = deps.hostedBundle.target ?? HOSTED_BUNDLE;
    const before = readBakedPaths(artifacts);
    if (!probe.exists(hostedTarget) || bakedNeedsHostedBundle(before, probe)) {
      let fetchers: ReleaseFetchers | null = null;
      try { fetchers = await deps.hostedBundle.fetchers(); } catch { fetchers = null; }
      const got = fetchers === null
        ? { status: 'failed' as const, reason: 'release channel unavailable' }
        : await installHostedBundle(fetchers, {
          target: hostedTarget, verifyExisting: true,
          ...(deps.hostedBundle.publicKeyHex ? { publicKeyHex: deps.hostedBundle.publicKeyHex } : {}),
          ...(deps.hostedBundle.versionFile ? { versionFile: deps.hostedBundle.versionFile } : {}),
        });
      if (got.status === 'failed') {
        // Unknown = block: nothing is written, nothing re-pointed.
        return {
          refused: `the signed Provian runtime could not be installed or verified (${got.reason}); nothing was changed`,
          runtimeKind: 'package', runtimeRoot: hostedTarget, serviceMethod: 'unchanged', hookPath: null, hookAction: null,
          stillBroken: checkBakedTargets(before, probe).broken, otelExporter: 'unavailable', grokHooks: 'absent', notes,
        };
      }
      notes.push(got.status === 'installed' ? `installed the signed runtime (release ${got.version}) at ${hostedTarget}` : `verified the signed runtime at ${hostedTarget}`);
    }
    if (probe.exists(hostedTarget)) bundlePath = hostedTarget;
  }
  const target = resolveRuntimeTarget({ bundlePath, probe });
  // Repair prepares and bakes the pinned installer runtime, even on system Node26.
  if (!deps.execPath) await ensureInstallerNodeAvailable();
  const execPath = deps.execPath ?? resolveStoreCapableNodeBin();

  const serviceFiles = deps.serviceArtifacts ?? serviceArtifactPaths();
  const serviceBefore = readAll(serviceFiles);
  const serviceOptions = {
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://localhost:${deps.otlpPort}` },
    entrypoint: { command: execPath, args: target.observerArgs },
  };
  let svc = deps.installService(serviceOptions);
  // Re-pointed when a service definition changed, or — under cron or no supervisor, where the new line
  // does not touch the daemon already running — when that daemon is a package one and the service now
  // runs the bundle.
  let running: string | null = null;
  try { running = deps.runningObserverCommand?.() ?? null; } catch { running = null; }
  const oldDaemonStays = (svc.method === 'cron' || svc.method === 'detached') && target.kind === 'bundle' && runsPackageObserver(running);
  const repointed = readAll(serviceFiles) !== serviceBefore || oldDaemonStays
    || (target.kind === 'bundle' && deps.packageParentRunning?.() === true);

  let hookPath: string | null = null;
  let hookAction: string | null = null;
  try {
    const r = deps.installGlobalHook();
    hookPath = r.hookPath;
    hookAction = r.action;
    if (r.merged.length) notes.push(`kept your own hooks found in ~/.provian/hooks: ${r.merged.join(', ')}`);
  } catch (err) {
    notes.push(`git hook not installed: ${(err as Error).message}`);
  }

  // The SECOND witness. An endpoint is an address, not an exporter: OpenClaw
  // ships `diagnostics-otel` OFF, so the push path was dead even though the
  // receiver was listening. captureContent stays explicitly false.
  let otelExporter: RepairOutcome['otelExporter'] = 'unavailable';
  try {
    const otel = (deps.enableOtel ?? enableOpenClawOtel)();
    if (otel.changed) {
      otelExporter = 'enabled';
      notes.push(`OpenClaw OTel exporter enabled (backup: ${otel.backupPath}) — restart OpenClaw for it to take effect`);
    } else if (otel.reason === 'already_enabled') {
      otelExporter = 'already_enabled';
    } else if (otel.reason !== 'no_config') {
      notes.push(`OpenClaw OTel exporter not enabled: ${otel.reason}`);
    }
  } catch (err) {
    notes.push(`OpenClaw OTel exporter not enabled: ${(err as Error).message}`);
  }

  // the Grok hooks lane is retired. Remove the hook file an earlier
  // install wrote — only ever Provian's own; a foreign provian.json is reported,
  // never touched. (Grok is witnessed by its one lane: session files, proxy, OTel or the process lane.)
  const grokHooks: GrokHookRemoval = (deps.removeGrokHooks ?? (() => removeGrokHooks()))();
  if (grokHooks === 'foreign') notes.push('~/.grok/hooks/provian.json is not Provian\'s; left in place');
  if (grokHooks === 'error') notes.push('the retired Provian Grok hook file could not be removed');

  // Re-pointed: restart LAST, so the daemon that was running (which may be this repair's own parent,
  // and whose stop may end this process) is replaced by the new target after everything else is done.
  if (deps.restartService && repointed) {
    try {
      svc = deps.restartService(serviceOptions);
      notes.push('the observer service was re-pointed and restarted on the new runtime');
    } catch (err) {
      notes.push(`the observer service was re-pointed but could not be restarted (${(err as Error).message}); it runs the new runtime from its next start`);
    }
  }

  // Re-read what we just wrote and resolve every path it names.
  const baked = readBakedPaths(artifacts);
  const health = checkBakedTargets(baked, probe);
  if (baked.length === 0) notes.push('no baked script paths found after repair — nothing was installed');

  return {
    runtimeKind: target.kind,
    runtimeRoot: target.root,
    serviceMethod: svc.method,
    hookPath,
    hookAction,
    stillBroken: health.broken,
    otelExporter,
    grokHooks,
    notes,
  };
}

export function renderRepairOutcome(o: RepairOutcome): { lines: string[]; exitCode: number } {
  if (o.refused) {
    const lines = ['', `  Repair stopped: ${o.refused}.`];
    for (const n of o.notes) lines.push(`  note: ${n}`);
    if (o.stillBroken.length > 0) {
      lines.push('  These baked paths still do not resolve:');
      for (const p of o.stillBroken) lines.push(`    ${p}`);
    }
    lines.push('  Check this machine can reach the relay, then run repair again.');
    return { lines, exitCode: 1 };
  }
  const lines = [
    '',
    `  Runtime artifact: ${o.runtimeKind} — ${o.runtimeRoot}`,
    `  Observer service: reinstalled (${o.serviceMethod})`,
    o.hookPath ? `  git commit hook: ${o.hookAction} at ${o.hookPath}` : '  git commit hook: not installed',
    `  harness OTel exporter: ${o.otelExporter}`,
    `  retired Grok hook file: ${o.grokHooks}`,
  ];
  for (const n of o.notes) lines.push(`  note: ${n}`);
  if (o.stillBroken.length > 0) {
    lines.push('');
    lines.push('  STILL BROKEN — these baked paths do not resolve:');
    for (const p of o.stillBroken) lines.push(`    ${p}`);
    return { lines, exitCode: 1 };
  }
  lines.push('');
  lines.push('  Every baked path resolves. The observer can restart and the git hook can fire.');
  return { lines, exitCode: 0 };
}
