/**
 * Child processes started by the local MCP server never show a window on Windows.
 *
 * `runtime-env.ts` is carried byte-identical in the agent SDK and here, and the SDK starts every
 * program through its own `quiet-child` module. This is the MCP's counterpart: `spawnSync` for
 * `runtime-env.ts`, so both copies import the same name, and `runQuiet` for `installed-provian.ts`.
 */
import * as cp from 'child_process';

const HIDE = { windowsHide: true } as const;

type ArgsOrOpts<O> = readonly string[] | O | undefined;

export const spawnSync = ((file: string, a?: ArgsOrOpts<cp.SpawnSyncOptions>, b?: cp.SpawnSyncOptions) => {
  const args = Array.isArray(a) ? [...(a as readonly string[])] : [];
  const opts = (Array.isArray(a) ? b : a) as cp.SpawnSyncOptions | undefined;
  return cp.spawnSync(file, args, { ...(opts ?? {}), ...HIDE });
}) as typeof cp.spawnSync;

/** Run a program without a shell and return what it printed, whatever its exit code. Null when it could not start or was stopped. */
export function runQuiet(file: string, args: readonly string[], options: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number; readonly input?: string }): Promise<string | null> {
  return new Promise((resolve) => {
    const child = cp.execFile(file, [...args], { env: options.env, timeout: options.timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', ...HIDE }, (error, stdout) => {
      resolve(error !== null && typeof error.code !== 'number' ? null : stdout);
    });
    // A program that ends without reading its input is not an error here.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(options.input ?? '');
  });
}
