/**
 * Durable writes on Windows: a directory is never flushed there (Windows refuses it, EPERM), and
 * a file is flushed through a handle opened for writing.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fsyncDirectory, fsyncFile, flushOpenFlags, replacePrivateFileDurably } from './durable-sync';

describe('durable-sync', () => {
  it('Windows: a file is flushed through a writable handle; elsewhere read-only (RED: read-only on Windows)', () => {
    expect(flushOpenFlags('win32')).toBe('r+');
    expect(flushOpenFlags('darwin')).toBe('r');
    expect(flushOpenFlags('linux')).toBe('r');
  });

  it('Windows: a directory is not opened or flushed; elsewhere it is', () => {
    const missing = path.join(os.tmpdir(), `durable-sync-missing-${process.pid}-${Date.now()}`);
    // On Windows nothing is opened, so even a missing directory is no error...
    expect(() => fsyncDirectory(missing, fs, 'win32')).not.toThrow();
    // ...RED: elsewhere the directory is opened, so a missing one throws.
    expect(() => fsyncDirectory(missing, fs, 'darwin')).toThrow();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-sync-'));
    expect(() => fsyncDirectory(dir)).not.toThrow();
  });

  it('flushes a written file on this platform', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'durable-sync-')), 'f');
    fs.writeFileSync(file, 'x');
    expect(() => fsyncFile(file)).not.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('x');
  });

  it('no durable write in the SDK flushes a directory or a read-only handle except through here', () => {
    const roots = [path.join(__dirname)];
    const offenders: string[] = [];
    let scanned = 0;
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { walk(p); continue; }
        if (!p.endsWith('.ts') || p.endsWith('.test.ts') || p.endsWith('durable-sync.ts')) continue;
        scanned++;
        const s = fs.readFileSync(p, 'utf8');
        // A read-only open immediately flushed (the pattern Windows refuses).
        if (/fs\.openSync\((?:[^()]|\([^()]*\))*,\s*'r'\);\s*try \{ fs\.fsyncSync/.test(s)) offenders.push(path.relative(__dirname, p));
      }
    };
    roots.forEach(walk);
    expect(scanned).toBeGreaterThan(100);
    // Byte-frozen files keep their bytes; these two still flush that way (on Windows they fail
    // there: the frozen helper is replaced on the observer's paths, see below).
    expect(offenders.sort()).toEqual(['durable-private-file.ts', 'scripts/pending-device-registration.ts']);
    // RED: the pattern the scan looks for is the one the old code had.
    const scan = /fs\.openSync\((?:[^()]|\([^()]*\))*,\s*'r'\);\s*try \{ fs\.fsyncSync/;
    expect(scan.test("const d = fs.openSync(dir, 'r');\n try { fs.fsyncSync(d); } finally { fs.closeSync(d); }")).toBe(true);
    expect(scan.test("const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); }")).toBe(true);
  });

  it('replaces a private file in place on both paths, leaving no temp file (the Windows path flushes no directory)', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-replace-'));
      const file = path.join(dir, 'head.json');
      replacePrivateFileDurably(file, '{"a":1}', platform);
      replacePrivateFileDurably(file, '{"a":2}', platform);
      expect(fs.readFileSync(file, 'utf8')).toBe('{"a":2}');
      expect(fs.readdirSync(dir)).toEqual(['head.json']);
      if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('the observer\'s own durable writes go through the Windows-safe replace', () => {
    for (const f of ['meter/pe-store.ts', 'meter/export.ts', 'observer/session-ordinal-store.ts']) {
      const s = fs.readFileSync(path.join(__dirname, f), 'utf8');
      expect(s).toMatch(/replacePrivateFileDurably as atomicReplacePrivateFile \} from '[./]+durable-sync'/);
      // RED: not the posix-only helper directly.
      expect(s).not.toMatch(/from '[./]+durable-private-file'/);
    }
  });
});
