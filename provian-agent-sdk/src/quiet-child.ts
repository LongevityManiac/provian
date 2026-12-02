/**
 * quiet-child — the only way the SDK starts another program.
 *
 * The observer is a background program: the user never sees a window from it, on Windows or macOS.
 * Every program it starts goes through here, so:
 *   - on Windows each child is created hidden (`windowsHide`: no console window, no flash), whatever
 *     the caller passed;
 *   - on macOS `git` is never run where only Apple's stub is installed: `/usr/bin/git` without the
 *     command-line developer tools opens the "install developer tools" dialog. There the call fails
 *     as if git were not installed (ENOENT), which every caller already handles.
 * Nothing else in the SDK imports `child_process` (a test refuses it).
 */
import * as cp from 'child_process';
import fs from 'fs';
import path from 'path';

const HIDE = { windowsHide: true } as const;

let gitCheck: { at: number; ok: boolean } | null = null;
const GIT_CHECK_MS = 60_000;

function isExecutable(file: string): boolean {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
}

/**
 * Would running `git` here start a real git (true), or Apple's stub that asks to install the
 * developer tools (false)? Read from the filesystem only: nothing is started to find out.
 */
export function macGitRuns(env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): boolean {
  if (gitCheck && now - gitCheck.at < GIT_CHECK_MS) return gitCheck.ok;
  let ok = false;
  const first = (env.PATH ?? '/usr/bin:/bin').split(':').filter(Boolean).map((d) => path.join(d, 'git')).find(isExecutable);
  if (first && first !== '/usr/bin/git') ok = true;
  else if (first) {
    // The stub runs the real git from the selected developer directory, when there is one.
    let dev: string | null = env.DEVELOPER_DIR ?? null;
    if (!dev) { try { dev = fs.readlinkSync('/var/db/xcode_select_link'); } catch { dev = null; } }
    const dirs = dev ? [dev] : ['/Applications/Xcode.app/Contents/Developer', '/Library/Developer/CommandLineTools'];
    ok = dirs.some((d) => isExecutable(path.join(d, 'usr', 'bin', 'git')));
  }
  gitCheck = { at: now, ok };
  return ok;
}

/** Forget the cached developer-tools answer (tests). */
export function resetMacGitCheck(): void { gitCheck = null; }

function isGit(file: string): boolean {
  return file === 'git' || file === '/usr/bin/git';
}

function refuseStubGit(file: string): void {
  if (process.platform === 'darwin' && isGit(file) && !macGitRuns()) {
    const err = new Error(`spawn ${file} ENOENT (no developer tools: Apple's git stub would open a dialog)`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  }
}

/** The program a shell command line starts first (`git -C … log` → `git`). */
function commandProgram(command: string): string {
  return command.trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, '') ?? '';
}

type ArgsOrOpts<O> = readonly string[] | O | undefined;
function split<O extends object>(a: ArgsOrOpts<O>, b: O | undefined): { args: string[]; opts: O | undefined } {
  return Array.isArray(a) ? { args: [...(a as readonly string[])], opts: b } : { args: [], opts: a as O | undefined };
}

export const execFileSync = ((file: string, a?: ArgsOrOpts<cp.ExecFileSyncOptions>, b?: cp.ExecFileSyncOptions) => {
  refuseStubGit(file);
  const { args, opts } = split(a, b);
  return cp.execFileSync(file, args, { ...(opts ?? {}), ...HIDE });
}) as typeof cp.execFileSync;

export const execSync = ((command: string, opts?: cp.ExecSyncOptions) => {
  refuseStubGit(commandProgram(command));
  return cp.execSync(command, { ...(opts ?? {}), ...HIDE });
}) as typeof cp.execSync;

export const spawnSync = ((file: string, a?: ArgsOrOpts<cp.SpawnSyncOptions>, b?: cp.SpawnSyncOptions) => {
  refuseStubGit(file);
  const { args, opts } = split(a, b);
  return cp.spawnSync(file, args, { ...(opts ?? {}), ...HIDE });
}) as typeof cp.spawnSync;

export const spawn = ((file: string, a?: ArgsOrOpts<cp.SpawnOptions>, b?: cp.SpawnOptions) => {
  refuseStubGit(file);
  const { args, opts } = split(a, b);
  return cp.spawn(file, args, { ...(opts ?? {}), ...HIDE });
}) as typeof cp.spawn;

export const execFile = ((file: string, a?: unknown, b?: unknown, c?: unknown) => {
  // (file, args?, options?, callback?) with every optional middle argument.
  const parts = [a, b, c];
  const callback = parts.find((p) => typeof p === 'function') as ((err: Error | null, stdout: string, stderr: string) => void) | undefined;
  const args = Array.isArray(a) ? [...(a as string[])] : [];
  const opts = parts.find((p) => p && typeof p === 'object' && !Array.isArray(p)) as cp.ExecFileOptions | undefined;
  try {
    refuseStubGit(file);
  } catch (err) {
    if (callback) { process.nextTick(() => callback(err as Error, '', '')); return undefined as unknown as cp.ChildProcess; }
    throw err;
  }
  return cp.execFile(file, args, { ...(opts ?? {}), ...HIDE }, callback as never);
}) as typeof cp.execFile;

export type { ChildProcess, SpawnSyncReturns, ExecFileSyncOptions, SpawnOptions, SpawnSyncOptions } from 'child_process';
