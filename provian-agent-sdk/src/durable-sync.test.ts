/**
 * Durable writes on Windows: a directory is never flushed there (Windows refuses it, EPERM), and
 * a file is flushed through a handle opened for writing.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fsyncDirectory, fsyncFile, flushOpenFlags } from './durable-sync';
import { atomicReplacePrivateFile } from './durable-private-file';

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

  it('no durable write on a user\'s machine (SDK, local MCP) flushes a directory or a read-only handle unguarded', () => {
    const roots = [__dirname, path.resolve(__dirname, '../../provian-mcp/src')];
    const offenders: string[] = [];
    let scanned = 0;
    // A read-only open flushed at once (Windows refuses it: EPERM), sync and async forms.
    const syncForm = /fs\.openSync\((?:[^()]|\([^()]*\))*,\s*'r'\);\s*try \{ fs\.fsyncSync/g;
    const asyncForm = /await open\((?:[^()]|\([^()]*\))*,\s*(?:'r'|constants\.O_RDONLY)\);\s*try \{ await \w+\.sync\(\)/g;
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
        if (!p.endsWith('.ts') || p.endsWith('.test.ts') || p.endsWith('durable-sync.ts')) continue;
        scanned++;
        const s = fs.readFileSync(p, 'utf8');
        // A read-only handle kept and flushed a few lines later (open, check, flush).
        for (const m of s.matchAll(/const (\w+) = fs\.openSync\((?:[^()]|\([^()]*\))*,\s*'r'\);/g)) {
          const after = s.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 800);
          if (after.includes(`fs.fsyncSync(${m[1]})`)) offenders.push(path.relative(path.resolve(__dirname, '../..'), p));
        }
        for (const re of [syncForm, asyncForm]) {
          for (const m of s.matchAll(re)) {
            // Allowed only behind a Windows guard just above it.
            if (!/win32|windows/.test(s.slice(Math.max(0, (m.index ?? 0) - 300), m.index))) offenders.push(path.relative(path.resolve(__dirname, '../..'), p));
          }
        }
      }
    };
    roots.forEach(walk);
    expect(scanned).toBeGreaterThan(150);
    expect(offenders).toEqual([]);
    // RED: the open-check-flush form the keystore and MCP credentials had.
    const kept = "const installedFd = fs.openSync(filePath, 'r');\n try { const st = fs.fstatSync(installedFd); fs.fsyncSync(installedFd); } finally {}";
    expect(/const (\w+) = fs\.openSync\((?:[^()]|\([^()]*\))*,\s*'r'\);/.exec(kept)?.[1]).toBe('installedFd');
    // RED: both forms, unguarded, are caught.
    const old = "const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); }";
    expect([...old.matchAll(syncForm)].length).toBe(1);
    expect([..."const parent = await open(dir, 'r');\n try { await parent.sync(); } finally {}".matchAll(asyncForm)].length).toBe(1);
  });

  it('replaces a private file durably on this platform, leaving no temp file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-replace-'));
    const file = path.join(dir, 'head.json');
    atomicReplacePrivateFile(file, '{"a":1}');
    atomicReplacePrivateFile(file, '{"a":2}');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"a":2}');
    expect(fs.readdirSync(dir)).toEqual(['head.json']);
  });
});
