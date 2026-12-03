/**
 * Child processes started by the local MCP server never show a window on Windows.
 *
 * `runtime-env.ts` is carried byte-identical in the agent SDK and here, and the SDK starts every
 * program through its own `quiet-child` module. This is the MCP's counterpart for the one call
 * `runtime-env.ts` makes, so both copies import the same name.
 */
import * as cp from 'child_process';

const HIDE = { windowsHide: true } as const;

type ArgsOrOpts<O> = readonly string[] | O | undefined;

export const spawnSync = ((file: string, a?: ArgsOrOpts<cp.SpawnSyncOptions>, b?: cp.SpawnSyncOptions) => {
  const args = Array.isArray(a) ? [...(a as readonly string[])] : [];
  const opts = (Array.isArray(a) ? b : a) as cp.SpawnSyncOptions | undefined;
  return cp.spawnSync(file, args, { ...(opts ?? {}), ...HIDE });
}) as typeof cp.spawnSync;
