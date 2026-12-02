/**
 * The local MCP server's durable-write helper, on every platform: on Windows a directory is never
 * opened or flushed (Windows refuses it, EPERM) and a file is flushed through a writable handle;
 * elsewhere both are flushed as before.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fsyncDirectory, flushOpenFlags } from './durable-sync';

describe('durable-sync (local MCP)', () => {
  it('Windows: a file is flushed through a writable handle; elsewhere read-only', () => {
    expect(flushOpenFlags('win32')).toBe('r+');
    expect(flushOpenFlags('darwin')).toBe('r');
    expect(flushOpenFlags('linux')).toBe('r');
  });

  it('Windows: a directory is not opened or flushed; elsewhere it is', () => {
    const calls: string[] = [];
    const io = {
      openSync: ((p: fs.PathLike) => { calls.push(`open ${String(p)}`); return 7; }) as typeof fs.openSync,
      fsyncSync: ((fd: number) => { calls.push(`fsync ${fd}`); }) as typeof fs.fsyncSync,
      closeSync: ((fd: number) => { calls.push(`close ${fd}`); }) as typeof fs.closeSync,
    };
    fsyncDirectory('/state', io, 'win32');
    expect(calls).toEqual([]);
    // RED: elsewhere the directory is opened, flushed and closed.
    fsyncDirectory('/state', io, 'darwin');
    expect(calls).toEqual(['open /state', 'fsync 7', 'close 7']);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-durable-sync-'));
    expect(() => fsyncDirectory(dir)).not.toThrow();
  });
});
