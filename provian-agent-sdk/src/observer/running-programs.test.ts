import { describe, it, expect } from 'vitest';
import { ProgramSightings, SIGHTING_MERGE_GAP_MS, sightingsVerdict, windowsArgv, windowsProcessLister, parseWmicList, runningNames, describedProgramRunning, type WindowsRunner } from './running-programs';
import { processIsProgram } from './program-witness';
import { tableLookup } from './peer-process';
import { ProcessTable } from './process-table';

const POLL = 5_000;
const reads = (...rows: Array<[number, Record<string, boolean>]>): ProgramSightings => {
  const s = new ProgramSightings(ProgramSightings.empty(), POLL);
  for (const [at, up] of rows) s.record(at, new Map(Object.entries(up)));
  return s;
};

describe('program sightings', () => {
  it('RED: a record timed while the daemon was not reading (a gap longer than the merge gap) is not observed, though the program ran at the reads either side; inside a short gap it is live', () => {
    const t0 = 1_000_000;
    const long = reads([t0, { foo: true }], [t0 + 2 * 3_600_000, { foo: true }]);
    expect(long.verdict(['foo'], t0 + 3_600_000)).toBe('program_not_observed');
    expect(sightingsVerdict(long, ['foo'], [t0 + 3_600_000])).toBe('program_not_observed');
    // Just outside one poll period of either read: still not observed.
    expect(long.verdict(['foo'], t0 + POLL + 1)).toBe('program_not_observed');
    expect(long.verdict(['foo'], t0 + 2 * 3_600_000 - POLL - 1)).toBe('program_not_observed');
    // Control: reads no further apart than the merge gap are continuous, and the program ran throughout.
    const gap = SIGHTING_MERGE_GAP_MS;
    const short = reads([t0, { foo: true }], [t0 + gap, { foo: true }]);
    expect(short.verdict(['foo'], t0 + gap / 2)).toBe('live');
    // RED: one millisecond more than the merge gap is not continuous.
    const over = reads([t0, { foo: true }], [t0 + gap + 2 * POLL + 1, { foo: true }]);
    expect(over.verdict(['foo'], t0 + POLL + 1 + gap / 2)).toBe('program_not_observed');
  });

  it('a name not looked for at a record\'s time is not observed; one looked for and not seen is not running', () => {
    const t0 = 1_000_000;
    const s = reads([t0, { a: false }], [t0 + 50_000, { a: false, b: false }], [t0 + 100_000, { a: false, b: false, c: true }]);
    expect(s.verdict(['a'], t0 + 20_000)).toBe('program_not_running');
    expect(s.verdict(['b'], t0 + 20_000)).toBe('program_not_observed');
    expect(s.verdict(['b'], t0 + 60_000)).toBe('program_not_running');
    // A name first looked for and seen at a read counts from the read before it, as any first sighting.
    expect(s.verdict(['c'], t0 + 60_000)).toBe('live');
    expect(s.verdict(['c'], t0 + 20_000)).toBe('program_not_observed');
    // Timed after the latest read: undecided.
    expect(s.verdict(['a'], t0 + 100_001)).toBe('hold');
    // A name dropped from the watch list is not observed after its last read.
    s.record(t0 + 150_000, new Map([['b', false]]));
    expect(s.verdict(['a'], t0 + 130_000)).toBe('program_not_observed');
    expect(s.verdict(['b'], t0 + 130_000)).toBe('program_not_running');
  });

  it('keeps what it watched across a save and restore; a state kept before names were watched refuses as not observed', () => {
    const t0 = 1_000_000;
    const s = reads([t0, { a: false }], [t0 + 30_000, { a: false }]);
    const back = new ProgramSightings(ProgramSightings.restore(JSON.parse(JSON.stringify(s.state))), POLL);
    expect(back.verdict(['a'], t0 + 10_000)).toBe('program_not_running');
    const legacy = new ProgramSightings(ProgramSightings.restore({ observed: [[t0, t0 + 30_000]], seen: {} }), POLL);
    expect(legacy.verdict(['a'], t0 + 10_000)).toBe('program_not_observed');
  });
});

describe('the Windows process table', () => {
  const CLAUDE_NPM = String.raw`"C:\Program Files\nodejs\node.exe" C:\Users\ana\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\cli.js --resume`;
  const OPENCLAW = String.raw`"C:\Program Files\nodejs\node.exe" --max-old-space-size=4096 "C:\Users\ana\AppData\Roaming\npm\node_modules\openclaw\dist\index.js" gateway`;
  const psJson = JSON.stringify([
    { ProcessId: 4, Name: 'System', ExecutablePath: null, CommandLine: null },
    { ProcessId: 812, Name: 'node.exe', ExecutablePath: String.raw`C:\Program Files\nodejs\node.exe`, CommandLine: CLAUDE_NPM },
    { ProcessId: 913, Name: 'node.exe', ExecutablePath: String.raw`C:\Program Files\nodejs\node.exe`, CommandLine: OPENCLAW },
    { ProcessId: 1001, Name: 'codex.exe', ExecutablePath: String.raw`C:\Users\ana\bin\codex.exe`, CommandLine: String.raw`C:\Users\ana\bin\codex.exe` },
  ]);
  const tasklist = '"System","4","Services","0","152 K"\r\n"node.exe","812","Console","1","90,000 K"\r\n"node.exe","913","Console","1","80,000 K"\r\n';
  const fake = (out: Record<string, string | Error>): { run: WindowsRunner; calls: string[] } => {
    const calls: string[] = [];
    return { calls, run: (file) => { calls.push(file); const v = out[file]; if (v === undefined || v instanceof Error) throw v ?? new Error('not found'); return v; } };
  };
  const openclaw = { program: 'openclaw', processNames: ['openclaw', 'node'], scriptPaths: [String.raw`C:\Users\ana\AppData\Roaming\npm\node_modules\openclaw`] };

  it('splits a command line as Windows programs split their own', () => {
    expect(windowsArgv(CLAUDE_NPM)).toEqual([String.raw`C:\Program Files\nodejs\node.exe`, String.raw`C:\Users\ana\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\cli.js`, '--resume']);
    expect(windowsArgv(String.raw`a.exe "x y" z\\"q" "w\"v" \\server\share`)).toEqual(['a.exe', 'x y', 'z\\q', 'w"v', String.raw`\\server\share`]);
    expect(windowsArgv('   ')).toEqual([]);
  });

  it('reads each process\'s command line, so Claude Code from npm and a described node script are seen; RED: tasklist\'s image names alone see neither', () => {
    const { run, calls } = fake({ 'powershell.exe': psJson, tasklist });
    const procs = windowsProcessLister(run, -1)();
    expect(calls).toEqual(['powershell.exe']);
    expect(procs).not.toBeNull();
    expect(runningNames(['claude', 'codex'], procs!)).toEqual(new Map([['claude', true], ['codex', true]]));
    expect(describedProgramRunning(openclaw, procs!)).toBe(true);
    expect(procs!.some(p => processIsProgram(openclaw, { pid: p.pid, args: p.argv.join(' '), argv: p.argv, ...(p.exe ? { exe: p.exe } : {}) }))).toBe(true);
    // RED: with image names only (PowerShell and wmic unavailable), a node.exe is only node.
    const names = windowsProcessLister(fake({ tasklist }).run, -1)();
    expect(names).not.toBeNull();
    expect(runningNames(['claude'], names!).get('claude')).toBe(false);
    expect(describedProgramRunning(openclaw, names!)).toBe(false);
  });

  it('falls back to wmic\'s list where PowerShell cannot run', () => {
    const wmic = [
      '', '', 'CommandLine=', 'ExecutablePath=', 'Name=System', 'ProcessId=4', '', '',
      `CommandLine=${CLAUDE_NPM}`, String.raw`ExecutablePath=C:\Program Files\nodejs\node.exe`, 'Name=node.exe', 'ProcessId=812', '', '',
    ].join('\r\r\n');
    expect(parseWmicList(wmic).map(p => [p.pid, p.argv.length])).toEqual([[4, 1], [812, 3]]);
    const { run, calls } = fake({ 'powershell.exe': new Error('blocked by policy'), wmic, tasklist });
    const procs = windowsProcessLister(run, -1)();
    expect(calls).toEqual(['powershell.exe', 'wmic']);
    expect(runningNames(['claude'], procs!).get('claude')).toBe(true);
  });

  it('RED: a table nothing can read is null (decisions wait), and the daemon is never one of the processes', () => {
    expect(windowsProcessLister(fake({}).run, -1)()).toBeNull();
    expect(windowsProcessLister(fake({ 'powershell.exe': 'not json', wmic: '', tasklist: '' }).run, -1)()).toBeNull();
    const procs = windowsProcessLister(fake({ 'powershell.exe': psJson }).run, 812)();
    expect(procs!.map(p => p.pid)).toEqual([4, 913, 1001]);
    // A single process comes back from PowerShell as one object, not an array.
    expect(windowsProcessLister(fake({ 'powershell.exe': JSON.stringify({ ProcessId: 1001, Name: 'codex.exe', ExecutablePath: null, CommandLine: null }) }).run, -1)()!.map(p => p.argv)).toEqual([['codex.exe']]);
  });
});

describe('a described program is seen by its script however the command line spells the path', () => {
  const openclaw = { program: 'openclaw', processNames: ['openclaw', 'node'], scriptPaths: [String.raw`C:\Users\ana\AppData\Roaming\npm\node_modules\openclaw`] };
  const node = String.raw`C:\Program Files\nodejs\node.exe`;
  const seen = (script: string): boolean => describedProgramRunning(openclaw, [{ pid: 9, exe: node, argv: [node, script, 'gateway'] }]);

  it("npm's cmd shim (doubled backslash), its PowerShell shim (forward slashes) and another case all match on Windows", () => {
    expect(seen(String.raw`C:\Users\ana\AppData\Roaming\npm\\node_modules\openclaw\dist\index.js`)).toBe(true);
    expect(seen('C:\\Users\\ana\\AppData\\Roaming\\npm/node_modules/openclaw/dist/index.js')).toBe(true);
    expect(seen(String.raw`c:\users\ana\appdata\roaming\npm\node_modules\OpenClaw\dist\index.js`)).toBe(true);
  });

  it('RED: a sibling package or another directory never matches', () => {
    expect(seen(String.raw`C:\Users\ana\AppData\Roaming\npm\node_modules\openclaw-fork\dist\index.js`)).toBe(false);
    expect(seen(String.raw`C:\Users\ana\AppData\Roaming\npm\node_modules\other\openclaw\index.js`)).toBe(false);
  });

  it('a macOS script path with a space in it matches though the command line was split on spaces; RED: a different path does not', () => {
    const mac = { program: 'openclaw', processNames: ['openclaw', 'node'], scriptPaths: ['/Users/ana/My Tools/node_modules/openclaw'] };
    const line = (rest: string) => ['/usr/local/bin/node', ...rest.split(/\s+/)];
    expect(describedProgramRunning(mac, [{ pid: 9, exe: '/usr/local/bin/node', argv: line('/Users/ana/My Tools/node_modules/openclaw/dist/index.js gateway') }])).toBe(true);
    expect(describedProgramRunning(mac, [{ pid: 9, exe: '/usr/local/bin/node', argv: line('/Users/ana/My Other/node_modules/openclaw/dist/index.js gateway') }])).toBe(false);
  });
});

describe('a script root that is a file or a package directory, followed by arguments', () => {
  const nodeBin = '/usr/local/bin/node';
  const line = (rest: string) => [nodeBin, ...rest.split(/\s+/)];
  const running = (root: string, rest: string): boolean =>
    describedProgramRunning({ program: 'openclaw', processNames: ['openclaw', 'node'], scriptPaths: [root] }, [{ pid: 9, exe: nodeBin, argv: line(rest) }]);

  it('macOS: a script file with a space in its path, run with arguments, matches', () => {
    expect(running('/Users/ana/My Tools/openclaw.mjs', '/Users/ana/My Tools/openclaw.mjs gateway --port 18789')).toBe(true);
    expect(running('/Users/ana/My Tools/openclaw.mjs', '/Users/ana/My Tools/openclaw.mjs')).toBe(true);
  });

  it('macOS: node started on the package directory itself, with arguments, matches', () => {
    expect(running('/Users/ana/My Tools/pkg', '/Users/ana/My Tools/pkg gateway')).toBe(true);
  });

  it('a script after `--` matches without the `--`', () => {
    expect(running('/Users/ana/My Tools/node_modules/openclaw', '-- /Users/ana/My Tools/node_modules/openclaw/dist/index.js gateway')).toBe(true);
    expect(running('/opt/openclaw.mjs', '--no-warnings -- /opt/openclaw.mjs gateway')).toBe(true);
  });

  it('RED: another file beside the root, a longer name, or an argument naming the root never matches', () => {
    expect(running('/Users/ana/My Tools/openclaw.mjs', '/Users/ana/My Tools/openclaw.mjs.bak gateway')).toBe(false);
    expect(running('/Users/ana/My Tools/openclaw.mjs', '/Users/ana/My Tools/other.mjs gateway')).toBe(false);
    expect(running('/Users/ana/My Tools/pkg', '/Users/ana/My Tools/pkg2 gateway')).toBe(false);
    expect(running('/opt/openclaw.mjs', '/opt/other.mjs /opt/openclaw.mjs')).toBe(false);
    expect(running('/opt/openclaw.mjs', '-e /opt/openclaw.mjs')).toBe(false);
  });
});

describe('the Windows peer lookup splits a command line as Windows does', () => {
  it('a proxy client run by node from an npm shim is identified by its script; RED: escape-style splitting would not be', async () => {
    const commandLine = String.raw`"C:\Program Files\nodejs\node.exe" "C:\Users\ana\AppData\Roaming\npm\\node_modules\openclaw\dist\index.js" gateway`;
    const program = { processNames: ['openclaw', 'node'], scriptPaths: [String.raw`C:\Users\ana\AppData\Roaming\npm\node_modules\openclaw`] };
    const exe = String.raw`C:\Program Files\nodejs\node.exe`;
    const table = new ProcessTable({ ask: async (c) => (c === 'O' ? { pid: 9 } : { procs: [{ pid: 9, ppid: 1, name: 'node.exe', exe, cmd: commandLine }] }), stop: () => {} }, 'win32');
    const peer = await tableLookup(table, 'win32', 53001, 4320);
    expect(processIsProgram(program, peer![0])).toBe(true);
    // Without Windows splitting the backslashes are read as escapes and the path is lost.
    expect(processIsProgram(program, { pid: 9, exe, args: commandLine })).toBe(false);
  });
});
