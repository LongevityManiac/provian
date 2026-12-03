/**
 * `~/.provian/bin/provian` a one-line wrapper so a hosted agent can type
 * `"$HOME/.provian/bin/provian" <verb>` from its shell instead of `<node> ~/.provian/agent.js <verb>`
 *.
 *
 * On Windows the wrapper is `~\.provian\bin\provian.cmd`, which runs the same way in PowerShell
 * and in cmd (the installer puts `~\.provian\bin` on the user's PATH, so `provian <verb>` works in
 * a new window, and `& "$HOME\.provian\bin\provian.cmd" <verb>` works anywhere). No `.ps1` is
 * written: PowerShell's default execution policy refuses to run one. A POSIX `provian` file an
 * earlier install wrote there is removed, since Windows cannot run it.
 *
 * The wrapper execs an ABSOLUTE node — the runtime that wrote it (`process.execPath`), exactly as
 * the git hook bakes its node (`hook-install.ts::resolveReportPeCmd`). A hosted box may have no
 * `node` on PATH at all: the bootstrap prelude fetches a private runtime to
 * `~/.provian/node/bin/node` and runs the bundle with it, so a bare `exec node` would fail there
 * ( , defect 5). Because the content names the runtime, the wrapper is rewritten
 * whenever the runtime moves: it is (re)written on every daemon start, on `repair`, and whenever
 * an act verb runs, each by the node running the bundle — so a runtime heal (the daemon re-exec'd
 * onto a store-capable node) carries into the wrapper on the next start.
 *
 * Idempotent (rewritten only when its content differs), 0755, and it only ever names the hosted
 * bundle path. Never throws.
 */
import * as fs from 'fs';
import * as path from 'path';
import { homedir } from 'os';
import { resolveStoreCapableNodeBin } from './observer/node-runtime-heal';

export function provianShimPath(home: string = homedir(), plat: NodeJS.Platform = process.platform): string {
  return path.join(home, '.provian', 'bin', plat === 'win32' ? 'provian.cmd' : 'provian');
}

/** Set by the wrapper on a command the agent typed (see the `observe` verb in bootstrap.ts). */
export const SHIM_ENV = 'PROVIAN_VIA_SHIM';

/**
 * Read AND remove the wrapper's marker from this process's environment (review r2 #1).
 * The marker describes the command the agent typed — it must never ride into a daemon this
 * process spawns (`configure` / `repair` restart the observer; a daemon that inherited it
 * would read itself as a second `observe` request and exit). Call once, at entry.
 */
export function takeShimMarker(env: NodeJS.ProcessEnv = process.env): boolean {
  const via = env[SHIM_ENV] === '1';
  delete env[SHIM_ENV];
  return via;
}

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** The wrapper's exact bytes (pure — unit-testable). `nodeBin` is an absolute node path. */
export function provianShimContent(bundlePath: string, nodeBin: string): string {
  return [
    '#!/bin/sh',
    '# Provian agent verbs — `provian help` lists them. Written by the Provian install; safe to delete.',
    '# Marks a command the agent typed: `observe` through this wrapper starts the daemon detached and',
    '# returns (never runs it in the agent\'s shell).',
    `${SHIM_ENV}=1 exec ${shQuote(nodeBin)} ${shQuote(bundlePath)} "$@"`,
    '',
  ].join('\n');
}

/**
 * A path inside a cmd double-quoted string: `"` cannot occur in a Windows path, and `%` is the
 * only character cmd still expands there (doubled, it is a literal percent).
 */
const cmdQuote = (s: string): string => `"${s.replace(/%/g, '%%')}"`;

/**
 * The Windows wrapper's exact bytes (pure). `setlocal` keeps the marker out of the caller's cmd
 * session; the exit code is node's.
 */
export function provianCmdShimContent(bundlePath: string, nodeBin: string): string {
  return [
    '@echo off',
    'rem Provian agent verbs: `provian help` lists them. Written by the Provian install; safe to delete.',
    'rem Marks a command the agent typed: `observe` through this wrapper starts the daemon detached and returns.',
    'setlocal',
    `set "${SHIM_ENV}=1"`,
    `${cmdQuote(nodeBin)} ${cmdQuote(bundlePath)} %*`,
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n');
}

export type ShimOutcome = 'installed' | 'updated' | 'unchanged' | 'skipped' | 'error';

/**
 * Write the wrapper for `bundlePath`, when the running artifact IS the hosted single-file bundle
 * (`~/.provian/agent.js`). A package install has its own `provian`/`agent-sdk` bins; nothing is
 * written for it. `nodeBin` defaults to the store-capable runtime; a non-absolute value is refused
 * ('error') rather than baked, since the whole point is not to depend on PATH.
 */
export function ensureProvianShim(
  bundlePath: string | undefined,
  home: string = homedir(),
  // the store-capable node (the running one when it can read the harness
  // stores, else ~/.provian/node), never a Node 20 that happened to run the writer.
  nodeBin: string = resolveStoreCapableNodeBin(),
  plat: NodeJS.Platform = process.platform,
): ShimOutcome {
  try {
    const hosted = path.join(home, '.provian', 'agent.js');
    if (!bundlePath || path.resolve(bundlePath) !== path.resolve(hosted)) return 'skipped';
    if (!nodeBin || !(plat === 'win32' ? path.win32.isAbsolute(nodeBin) : path.isAbsolute(nodeBin))) return 'error';
    const target = provianShimPath(home, plat);
    const content = plat === 'win32' ? provianCmdShimContent(hosted, nodeBin) : provianShimContent(hosted, nodeBin);
    if (plat === 'win32') removeStalePosixShim(home);
    let existing: string | null = null;
    try { existing = fs.readFileSync(target, 'utf8'); } catch { existing = null; }
    if (existing === content) return 'unchanged';
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content, { mode: 0o755 });
    fs.renameSync(tmp, target);
    try { fs.chmodSync(target, 0o755); } catch { /* best effort on non-POSIX FS */ }
    return existing === null ? 'installed' : 'updated';
  } catch {
    return 'error';
  }
}

/** Windows: remove the POSIX wrapper an earlier install wrote (only Provian's own). */
function removeStalePosixShim(home: string): void {
  const stale = path.join(home, '.provian', 'bin', 'provian');
  try {
    const text = fs.readFileSync(stale, 'utf8');
    if (text.startsWith('#!/bin/sh') && text.includes(`${SHIM_ENV}=1 exec `)) fs.unlinkSync(stale);
  } catch { /* absent */ }
}
