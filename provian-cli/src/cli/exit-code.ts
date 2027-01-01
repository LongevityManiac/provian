/** What the process exits with once a command has printed its result. */

/** Codes the SDK gave the results of its own commands: 2 when something in the command was wrong. */
const given = new WeakMap<object, number>();

export function withExitCode<T extends object>(result: T, code: number): T {
  given.set(result, code);
  return result;
}

/**
 * 0: done. 1: an error, or a check that did not pass. 2: a mistake in an SDK command's arguments.
 * 3: a PE export that verifies but is incomplete (`provian pes verify`). 4: a receipt check that
 * could not be run (`provian receipt check`).
 */
export function exitCodeOf(command: string | undefined, result: Record<string, unknown>): number {
  const own = given.get(result);
  if (own !== undefined) return own;
  if (result.status === 'error') return 1;
  if (result.status === 'incomplete') return 3;
  return command === 'receipt' && result.status === 'unavailable' ? 4 : 0;
}
