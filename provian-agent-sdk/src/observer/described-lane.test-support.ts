/**
 * Test support for the described lane's liveness rule: a fixed process table holding the described
 * programs, and file times pinned to a test's own clock (`stamp`), so a suite that writes records at
 * fixed times reads them as written live. Suites that test the rule itself pass their own values.
 */
import type { FileTimes } from './plugins/transcript/TranscriptPlugin';
import type { RunningProcess } from './running-programs';

export function liveAt(stamp: number, ...programs: string[]): { processes: () => RunningProcess[]; fileTimes: () => FileTimes } {
  return {
    processes: () => programs.map((name, i) => ({ pid: 900_000 + i, comm: name, argv: [name] })),
    fileTimes: () => ({ birthMs: stamp, mtimeMs: stamp }),
  };
}
