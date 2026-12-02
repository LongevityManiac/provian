/**
 * Test support for the described lane's liveness rule: a fixed process table holding the described
 * programs, sightings of them around the test's own clock (`stamp`), and file times pinned to it, so a
 * suite that writes records at fixed times reads them as written live. Suites that test the rule itself pass their own values.
 */
import type { FileTimes } from './plugins/transcript/TranscriptPlugin';
import type { RunningProcess, SightingsState } from './running-programs';

/** Also: the daemon saw the programs running for the hour around `stamp`, as a daemon running then would have. */
export function liveAt(stamp: number, ...programs: string[]): { processes: () => RunningProcess[]; fileTimes: () => FileTimes; sightings: SightingsState } {
  const span: [number, number] = [stamp - 3_600_000, stamp + 3_600_000];
  return {
    processes: () => programs.map((name, i) => ({ pid: 900_000 + i, comm: name, argv: [name] })),
    fileTimes: () => ({ birthMs: stamp, mtimeMs: stamp }),
    sightings: {
      observed: [[...span]],
      seen: Object.fromEntries(programs.map(name => [name, [[span[0], span[1], 0] as [number, number, number]]])),
      watched: Object.fromEntries(programs.map(name => [name, [[...span] as [number, number]]])),
    },
  };
}
