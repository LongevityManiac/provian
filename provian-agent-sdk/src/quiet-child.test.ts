/**
 * The observer is a background program: nothing it starts shows a window, and on a Mac without the
 * developer tools it never runs Apple's git stub (which opens the "install developer tools" dialog).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const calls: Array<{ fn: string; opts: Record<string, unknown> }> = [];
vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  const record = (fn: string) => (_f: string, a?: unknown, b?: unknown) => {
    calls.push({ fn, opts: ((Array.isArray(a) ? b : a) ?? {}) as Record<string, unknown> });
    return fn === 'spawn' || fn === 'execFile' ? ({ on: () => {}, pid: 1 } as unknown) : fn === 'spawnSync' ? { status: 0, stdout: '' } : '';
  };
  return { ...actual, execFileSync: record('execFileSync'), execSync: record('execSync'), spawnSync: record('spawnSync'), spawn: record('spawn'), execFile: record('execFile') };
});

import * as quiet from './quiet-child';

const SRC = path.resolve(__dirname);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (/\.ts$/.test(e.name) && !/\.test\.ts$|test-support|\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Files that start programs some other way than through quiet-child. */
function directChildProcessUsers(files: readonly string[]): string[] {
  const direct = /from ['"](node:)?child_process['"]|require\(['"](node:)?child_process['"]\)/;
  return files.filter((f) => path.basename(f) !== 'quiet-child.ts')
    .filter((f) => fs.readFileSync(f, 'utf8').split('\n').some((l) => direct.test(l) && !/^\s*(\/\/|\*)/.test(l) && !/^\s*import type /.test(l)));
}

describe('every program the SDK starts goes through quiet-child', () => {
  it('no source file imports child_process itself', () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(100); // not an empty population
    expect(directChildProcessUsers(files)).toEqual([]);
  });

  it('RED: a file that imports child_process directly is caught', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-'));
    const f = path.join(dir, 'loud.ts');
    fs.writeFileSync(f, "import { spawn } from 'child_process';\n");
    expect(directChildProcessUsers([f])).toEqual([f]);
    fs.writeFileSync(f, "const { execFileSync } = require('node:child_process');\n");
    expect(directChildProcessUsers([f])).toEqual([f]);
  });
});

describe('quiet-child hides every child on Windows', () => {
  beforeEach(() => { calls.length = 0; });

  it('windowsHide is always set, even when a caller asks for a window', () => {
    quiet.execFileSync('x', ['a'], { windowsHide: false });
    quiet.execFileSync('x');
    quiet.execSync('x', { windowsHide: false });
    quiet.spawnSync('x', ['a'], { windowsHide: false });
    quiet.spawn('x', ['a'], { detached: true, windowsHide: false });
    quiet.execFile('x', ['a'], { windowsHide: false }, () => {});
    expect(calls.map((c) => c.fn)).toEqual(['execFileSync', 'execFileSync', 'execSync', 'spawnSync', 'spawn', 'execFile']);
    expect(calls.every((c) => c.opts.windowsHide === true)).toBe(true);
  });
});

describe.runIf(process.platform === 'darwin')('macOS: git runs only where it is real', () => {
  const bin = (dir: string, name: string): string => {
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, name);
    fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 });
    return f;
  };

  it('a git ahead of the stub on PATH runs; the stub alone with no developer tools does not (RED: no dialog)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitcheck-'));
    bin(path.join(root, 'brew'), 'git');
    quiet.resetMacGitCheck();
    expect(quiet.macGitRuns({ PATH: `${path.join(root, 'brew')}:/usr/bin` })).toBe(true);
    // Only Apple's stub, and a developer directory with no git in it.
    quiet.resetMacGitCheck();
    expect(quiet.macGitRuns({ PATH: '/usr/bin', DEVELOPER_DIR: path.join(root, 'empty-dev') })).toBe(false);
    // The stub with a developer directory holding git: real.
    bin(path.join(root, 'dev', 'usr', 'bin'), 'git');
    quiet.resetMacGitCheck();
    expect(quiet.macGitRuns({ PATH: '/usr/bin', DEVELOPER_DIR: path.join(root, 'dev') })).toBe(true);
  });

  it('RED: with only the stub, a git call fails as not installed and nothing is started', () => {
    const before = process.env.PATH, dev = process.env.DEVELOPER_DIR;
    process.env.PATH = '/usr/bin:/bin';
    process.env.DEVELOPER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nodev-'));
    quiet.resetMacGitCheck();
    calls.length = 0;
    try {
      expect(() => quiet.execFileSync('git', ['status'])).toThrow(/ENOENT/);
      expect(() => quiet.execSync('git -C /tmp log -1')).toThrow(/ENOENT/);
      let err: Error | null = null;
      quiet.execFile('git', ['status'], (e) => { err = e; });
      return new Promise<void>((resolve) => setImmediate(() => {
        expect(err?.message).toMatch(/ENOENT/);
        expect(calls).toEqual([]);
        // Control: another program still runs.
        quiet.execFileSync('/bin/echo', ['ok']);
        expect(calls.map((c) => c.fn)).toEqual(['execFileSync']);
        resolve();
      }));
    } finally {
      process.env.PATH = before;
      if (dev === undefined) delete process.env.DEVELOPER_DIR; else process.env.DEVELOPER_DIR = dev;
      quiet.resetMacGitCheck();
    }
  });
});
