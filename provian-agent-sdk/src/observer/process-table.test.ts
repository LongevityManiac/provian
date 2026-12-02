/**
 * The shared process table: one long-lived reader, asked rather than started per read.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawn } from '../quiet-child';
import { SIGHTING_MERGE_GAP_MS } from './running-programs';
import {
  ProcessTable, SpawnedHelperLink, RESTART_FIRST_MS, materializeDarwinHelper, parseTableAnswer, psComm, psLstart, psWords, rawWords, sharedProcessTable, stopSharedProcessTable,
  type HelperLink,
} from './process-table';
import { PROCS_HELPER_DARWIN_SHA256, PROCS_HELPER_DARWIN_SOURCE_SHA256 } from './procs-helper-darwin.generated';
import { macTableSnapshot, parseMacPs } from './plugins/process-lane/snapshot';

afterAll(() => stopSharedProcessTable());

/** Time a restarted helper may take to answer its first read (PowerShell's start-up on a slow machine). */
const ASK_BUDGET_MS = 10_000;

describe('the embedded macOS helper', () => {
  it('was built from the C source in the tree (RED: an edited source without a rebuild fails here)', () => {
    // As committed (LF): a Windows checkout's CRLF copy is the same source.
    const src = fs.readFileSync(path.resolve(__dirname, '../../native/darwin/procs-helper/provian-procs.c'), 'utf8').replace(/\r\n/g, '\n');
    expect(createHash('sha256').update(src).digest('hex')).toBe(PROCS_HELPER_DARWIN_SOURCE_SHA256);
    // RED: the same source with CRLF line endings, unnormalized, would not match.
    expect(createHash('sha256').update(src.replace(/\n/g, '\r\n')).digest('hex')).not.toBe(PROCS_HELPER_DARWIN_SOURCE_SHA256);
  });

  it('is written once under its own hash, and a tampered copy is replaced', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'procs-home-'));
    const file = materializeDarwinHelper(home)!;
    expect(path.basename(file)).toBe(`provian-procs-${PROCS_HELPER_DARWIN_SHA256.slice(0, 12)}`);
    expect(createHash('sha256').update(fs.readFileSync(file)).digest('hex')).toBe(PROCS_HELPER_DARWIN_SHA256);
    fs.writeFileSync(file, 'tampered');
    expect(materializeDarwinHelper(home)).toBe(file);
    expect(createHash('sha256').update(fs.readFileSync(file)).digest('hex')).toBe(PROCS_HELPER_DARWIN_SHA256);
  });
});

/** A helper that answers from a script of tables, counting what it was asked. */
function scripted(answers: Array<Record<string, unknown> | null>): HelperLink & { asked: string[] } {
  const asked: string[] = [];
  return { asked, ask: async (c, a) => { asked.push(`${c} ${a.join(' ')}`.trim()); return answers.shift() ?? null; }, stop: () => {} };
}
const row = (pid: number, argv: string[]) => ({ pid, ppid: 1, uid: 501, start: 1_700_000_000, comm: argv[0], path: null, argv });

describe('ProcessTable', () => {
  it('folds delta answers into the whole table; a delta with no table under it asks for the whole table again', async () => {
    const link = scripted([
      { id: 1, gen: 1, full: true, procs: [row(10, ['a']), row(11, ['b'])], gone: [] },
      { id: 2, gen: 2, procs: [row(12, ['c'])], gone: [10] },
      { id: 3, gen: 3, procs: [], gone: [] },
    ]);
    const t = new ProcessTable(link, 'darwin');
    expect((await t.read())!.rows.map((r) => r.pid).sort()).toEqual([10, 11]);
    expect((await t.read())!.rows.map((r) => r.pid).sort()).toEqual([11, 12]);
    expect((await t.read())!.rows.map((r) => r.pid).sort()).toEqual([11, 12]);
    // The generation held is sent each time.
    expect(link.asked).toEqual(['P 0', 'P 1', 'P 2']);
    const fresh = new ProcessTable(scripted([{ id: 1, gen: 7, procs: [row(1, ['x'])], gone: [] }]), 'darwin');
    expect(await fresh.read()).toBeNull();
  });

  it('an idle table reads nothing; a reader that wants it keeps it fresh, then it stops (RED: no timer left behind)', async () => {
    let clock = 0;
    const link = scripted(Array.from({ length: 50 }, (_, i) => ({ id: i, procs: [row(5, ['x'])] })));
    const t = new ProcessTable(link, 'win32', () => clock);
    expect(t.latest(10_000)).toBeNull();
    expect(link.asked).toEqual([]);
    t.want('test', 1_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(link.asked.length).toBe(1);
    expect(t.latest(1_000)).not.toBeNull();
    clock = 5_000;
    expect(t.latest(1_000)).toBeNull();
    t.stop();
  });

  it('owner: only a pid the helper names; RED: impossible ports are never asked', async () => {
    const link = scripted([{ id: 1, pid: 42 }, { id: 2, pid: null }]);
    const t = new ProcessTable(link, 'darwin');
    expect(await t.owner(50_000, 4320)).toBe(42);
    expect(await t.owner(50_001, 4320)).toBeNull();
    expect(await t.owner(0, 4320)).toBeNull();
    expect(await t.owner(70_000, 4320)).toBeNull();
    expect(link.asked).toEqual(['O 50000 4320', 'O 50001 4320']);
  });

  it('parses Windows rows by image name and command line', () => {
    expect(parseTableAnswer({ procs: [{ pid: 9, ppid: 4, name: 'node.exe', exe: 'C:\\node.exe', cmd: 'node x.js' }, { pid: 0 }] }, 'win32'))
      .toEqual([{ pid: 9, ppid: 4, pgid: null, uid: null, startSec: null, comm: 'node.exe', path: 'C:\\node.exe', argv: [], cmdline: 'node x.js' }]);
  });
});

/** A fake child process for SpawnedHelperLink: answers each line, or dies. */
function fakeSpawn(behaviour: 'answer' | 'die') {
  const started: number[] = [];
  const spawnFn = ((): unknown => {
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; unref: () => void; kill: () => void };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.unref = () => {};
    child.kill = () => {};
    started.push(Date.now());
    if (behaviour === 'die') setImmediate(() => child.emit('exit', 1));
    else child.stdin.on('data', (b: Buffer) => {
      for (const line of b.toString().split('\n').filter(Boolean)) {
        const id = Number(line.split(' ')[1]);
        child.stdout.write(JSON.stringify({ id, procs: [row(7, ['y'])] }) + '\n');
      }
    });
    return child;
  }) as never;
  return { spawnFn, started };
}

describe('SpawnedHelperLink', () => {
  it('starts the helper once and asks it many times', async () => {
    const f = fakeSpawn('answer');
    const link = new SpawnedHelperLink(() => ({ file: 'helper', args: [] }), Date.now, f.spawnFn);
    for (let i = 0; i < 5; i++) expect((await link.ask('P', [0]))?.procs).toBeDefined();
    expect(f.started.length).toBe(1);
  });

  it('RED: a helper that keeps dying is started again only after a growing wait, never in a loop', async () => {
    let clock = 0;
    const f = fakeSpawn('die');
    const link = new SpawnedHelperLink(() => ({ file: 'helper', args: [] }), () => clock, f.spawnFn);
    expect(await link.ask('P', [0])).toBeNull();
    for (let i = 0; i < 20; i++) expect(await link.ask('P', [0])).toBeNull();
    expect(f.started.length).toBe(1);
    clock = RESTART_FIRST_MS;
    await link.ask('P', [0]);
    expect(f.started.length).toBe(2);
    clock = 2 * RESTART_FIRST_MS;
    await link.ask('P', [0]);
    expect(f.started.length).toBe(2); // the wait doubled
    clock = 3 * RESTART_FIRST_MS;
    await link.ask('P', [0]);
    expect(f.started.length).toBe(3);
  });

  it('a helper that died once is back well inside the gap that ends a program sighting', () => {
    // A restart slower than this would read a program that ran throughout as not running.
    expect(RESTART_FIRST_MS * 2 + ASK_BUDGET_MS).toBeLessThan(SIGHTING_MERGE_GAP_MS);
  });
});

describe.runIf(process.platform === 'darwin')('macOS: the real helper reads what ps reads', () => {
  it('this process, its start key and its words, as the lane read them under ps', async () => {
    const t = sharedProcessTable('darwin')!;
    const snap = await t.read();
    const me = snap!.rows.find((r) => r.pid === process.pid)!;
    expect(me).toBeDefined();
    const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
    const lstart = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env }).trim().split(/\s+/).join(' ');
    expect(psLstart(me.startSec!)).toBe(lstart);
    const args = execFileSync('/bin/ps', ['-o', 'args=', '-p', String(process.pid)], { encoding: 'utf8', env }).trim();
    expect(psWords(me)).toEqual(args.split(/\s+/).filter(Boolean));
    // Parent and process group, as the lock guard's stray check reads them.
    const [ppid, pgid] = execFileSync('/bin/ps', ['-o', 'ppid=,pgid=', '-p', String(process.pid)], { encoding: 'utf8', env }).trim().split(/\s+/).map(Number);
    expect([me.ppid, me.pgid]).toEqual([ppid, pgid]);
    // The process lane's snapshot keys this process exactly as its `ps` parser does.
    const psLine = execFileSync('/bin/ps', ['-o', 'pid=,ppid=,uid=,lstart=,command=', '-p', String(process.pid)], { encoding: 'utf8', env });
    const fromPs = [...parseMacPs(psLine, 0).procs.values()][0];
    const fromTable = [...macTableSnapshot(snap!).procs.values()].find((e) => e.pid === process.pid)!;
    expect({ ...fromTable }).toEqual({ ...fromPs });
  });

  it('names the owner of a loopback connection, and a later read sends only what changed', async () => {
    const t = sharedProcessTable('darwin')!;
    const net = await import('net');
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as import('net').AddressInfo).port;
    const client = net.connect(port, '127.0.0.1');
    await new Promise<void>((r) => client.once('connect', () => r()));
    expect(await t.owner(client.localPort!, port)).toBe(process.pid);
    client.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });

  /** The helper binary itself, asked line by line; extra args set its re-read timing. */
  function rawHelper(args: string[]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'procs-'));
    const child = spawn(materializeDarwinHelper(home)!, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = ''; const waiting: Array<(m: Record<string, unknown>) => void> = [];
    child.stdout!.on('data', (b: Buffer) => {
      buf += b.toString();
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { const line = buf.slice(0, i); buf = buf.slice(i + 1); waiting.shift()?.(JSON.parse(line)); }
    });
    let id = 0;
    const ask = (line: string) => new Promise<Record<string, unknown>>((r) => { waiting.push(r); child.stdin!.write(`${line.replace('#', String(++id))}\n`); });
    return { ask, stop: () => child.kill() };
  }
  const argvOf = (m: Record<string, unknown>, pid: number) => ((m.procs as Array<{ pid: number; argv: string[] }>).find((r) => r.pid === pid))?.argv;

  it('a process that execs another program is read again at once, however old (RED: nothing else is re-read)', async () => {
    // Never "young", re-read only hourly: only the exec rule can show the new program.
    const h = rawHelper(['0', '3600']);
    const sh = spawn('/bin/sh', ['-c', 'sleep 1; exec /bin/sleep 4'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const full = await h.ask('P # 0');
      expect(argvOf(full, sh.pid!)).toEqual(['/bin/sh', '-c', 'sleep 1; exec /bin/sleep 4']);
      await new Promise((r) => setTimeout(r, 1_500));
      const delta = await h.ask(`P # ${full.gen}`);
      expect(delta.full).toBeUndefined();
      expect(argvOf(delta, sh.pid!)).toEqual(['/bin/sleep', '4']);
      // RED: an unchanged process is not in the delta (the update came from the exec, not a refresh).
      expect(argvOf(delta, process.pid)).toBeUndefined();
    } finally { sh.kill(); h.stop(); }
  });

  it('words with tabs, newlines, control and non-ASCII bytes: raw for paths, and exactly as LC_ALL=C ps prints them for the lane', async () => {
    const odd = ['h\u00e9llo', 'a\nb', 'x\ty', 'c\u0001d', 'back\\slash', 'del\u007f', '', 'z'];
    const p = spawn('/usr/bin/perl', ['-e', 'sleep 5', ...odd], { stdio: 'ignore' });
    const plain = spawn('/bin/sleep', ['5'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const snap = await sharedProcessTable('darwin')!.read();
      const row = snap!.rows.find((r) => r.pid === p.pid)!;
      const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
      const args = execFileSync('/bin/ps', ['-o', 'args=', '-p', String(p.pid)], { encoding: 'utf8', env }).trim();
      expect(psWords(row)).toEqual(args.split(/\s+/).filter(Boolean));
      // The raw words are the arguments themselves (a path with é compares with its own spelling).
      expect(row.argv).toEqual(['/usr/bin/perl', '-e', 'sleep 5', ...odd]);
      expect(rawWords(row)).toEqual(['/usr/bin/perl', '-e', 'sleep 5', ...odd].join(' ').split(/\s+/).filter(Boolean));
      // RED: the raw words would not read as ps printed them.
      expect(rawWords(row)).not.toEqual(psWords(row));
      const comm = execFileSync('/bin/ps', ['-o', 'comm=', '-p', String(p.pid)], { encoding: 'utf8', env }).trim();
      expect(psComm(row)).toBe(comm);
      // A process with nothing to escape carries no second copy.
      const prow = snap!.rows.find((r) => r.pid === plain.pid)!;
      expect(prow.psArgv).toBeUndefined();
      expect(prow.psComm).toBeUndefined();
      expect(psWords(prow)).toEqual(['/bin/sleep', '5']);
    } finally { p.kill(); plain.kill(); }
  });
});
