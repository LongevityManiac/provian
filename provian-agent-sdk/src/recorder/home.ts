/**
 * Where the recorder keeps its files: `~/.provian/recorder`. The directory exists only once a person
 * has connected an app or added a project, and nothing is recorded before that.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { withFileLockSync } from '../meter/file-lock';

export function recorderDir(home: string = os.homedir()): string {
  return path.join(home, '.provian', 'recorder');
}

/** True once the person has set the recorder up on this computer. */
export function recorderConfigured(dir: string = recorderDir()): boolean {
  return fs.existsSync(dir);
}

const DAY_MS = 86_400_000;
/** The UTC day a moment falls on, `YYYY-MM-DD`. */
export function utcDay(ms: number): string { return new Date(ms).toISOString().slice(0, 10); }
/** The UTC month a moment falls in, `YYYY-MM`. */
export function monthOf(ms: number): string { return new Date(ms).toISOString().slice(0, 7); }
export function dayStartMs(day: string): number { return Date.parse(`${day}T00:00:00.000Z`); }
export function nextDay(day: string): string { return utcDay(dayStartMs(day) + DAY_MS); }

/** The last whole line of a file (its lines are short), or an empty one. */
function lastLine(fd: number, size: number): string {
  const b = Buffer.alloc(Math.min(size, 8 * 1024));
  fs.readSync(fd, b, 0, b.length, size - b.length);
  return b.toString('utf8').split('\n').slice(0, -1).pop() ?? '';
}

/**
 * Append whole lines and sync them to disk. A line cut short by a crash is closed first, so it spoils
 * only itself. The git hook, the commands and the observer all append, so it happens under a lock.
 * `lines` can be made from the file's last whole line.
 */
export function appendLines(file: string, lines: readonly string[] | ((last: string) => readonly string[])): void {
  if (typeof lines !== 'function' && !lines.length) return;
  withFileLockSync(`${file}.lock`, { timeoutMs: 5_000, staleMs: 0, syncOnly: true }, () => {
    const fd = fs.openSync(file, 'a+', 0o600);
    try {
      const size = fs.fstatSync(fd).size;
      const last = Buffer.alloc(1);
      const torn = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
      const add = typeof lines === 'function' ? lines(lastLine(fd, size)) : lines;
      fs.writeSync(fd, `${torn ? '\n' : ''}${add.join('\n')}\n`);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  });
}
