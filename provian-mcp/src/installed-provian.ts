/**
 * Run a command of the Provian program installed on this machine (`~/.provian/agent.js`). It holds
 * the PEs and the agent's key, so a tool that needs them runs it there and passes its answer on.
 *
 * Every process on the machine can read another's arguments, so only the command's name is one. A
 * client's name, a note, a body or a header goes in on stdin.
 */
import { existsSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import { runQuiet } from './quiet-child';
import type { InstalledProvianAnswer } from './core/types';

/** A receipt sends what is not sent yet, burns, uploads and publishes. Stopping it is safe: run again, it continues. */
const TIMEOUT_MS = 10 * 60_000;

export async function runInstalledProvian(
  args: readonly string[], env: NodeJS.ProcessEnv = process.env, bundle: string = path.join(homedir(), '.provian', 'agent.js'), timeoutMs = TIMEOUT_MS,
): Promise<InstalledProvianAnswer> {
  if (!existsSync(bundle)) return { status: 'not_installed' };
  // Asked first: a release that doesn't know a command must never be started with it.
  const help = await runQuiet(process.execPath, [bundle, 'help'], { env, timeoutMs: 30_000 });
  if (help === null || !help.includes('--args=-') || !help.split('\n').some((line) => line.trim().split(/\s+/)[0] === args[0])) return { status: 'too_old' };
  const [command, ...rest] = args;
  const out = await runQuiet(process.execPath, [bundle, command, '--args=-'], { env, timeoutMs, input: JSON.stringify(rest) });
  try {
    const result: unknown = JSON.parse(out ?? '');
    if (result !== null && typeof result === 'object' && !Array.isArray(result)) return { status: 'answered', result: result as Record<string, unknown> };
  } catch { /* no answer */ }
  return { status: 'no_answer' };
}
