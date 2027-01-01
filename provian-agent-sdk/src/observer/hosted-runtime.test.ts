/**
 * A package install (npm, npx's cache) moves onto the signed, self-updating hosted bundle — only
 * bytes the pinned release key signed are ever written.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { canonicalJson } from './release-signature';
import type { ReleaseManifest } from './self-update';
import { startHostedMoveLoop, installHostedBundle, moveToHostedBundle, runsFromNpxCache, runsFromPackage, type ReleaseFetchers } from './hosted-runtime';
import { resolveRuntimeTarget } from './runtime-install';

const KEY = ed25519.utils.randomPrivateKey();
const PUB = Buffer.from(ed25519.getPublicKey(KEY)).toString('hex');
const BUNDLE = Buffer.from('#!/usr/bin/env node\nconsole.log("bundle");\n');

function fetchers(bytes: Buffer = BUNDLE, key: Uint8Array = KEY): ReleaseFetchers {
  const manifest: ReleaseManifest = { version: 152, issued_at: '2026-12-01T00:00:00.000Z', bundle: { sha256: createHash('sha256').update(BUNDLE).digest('hex'), bytes: BUNDLE.length } };
  const signature = Buffer.from(ed25519.sign(new TextEncoder().encode(canonicalJson(manifest)), key)).toString('hex');
  const body = { manifest, signature };
  return { fetchManifest: async () => ({ body, bytes: JSON.stringify(body).length }), fetchBundle: async () => bytes };
}

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-hosted-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('installHostedBundle', () => {
  it('writes the signed bundle where the service will point, and resolveRuntimeTarget then prefers it over the package', async () => {
    const target = path.join(dir, '.provian', 'agent.js');
    const out = await installHostedBundle(fetchers(), { target, versionFile: path.join(dir, '.provian', 'release-version'), publicKeyHex: PUB });
    expect(out).toEqual({ status: 'installed', version: 152 });
    expect(fs.readFileSync(target)).toEqual(BUNDLE);
    expect(fs.readFileSync(path.join(dir, '.provian', 'release-version'), 'utf8')).toBe('152');
    // An npx-cache package root that is not a source tree would otherwise be baked.
    const pkg = path.join(dir, '.npm', '_npx', 'abc', 'node_modules', '@provian', 'agent-sdk', 'dist', 'observer');
    fs.mkdirSync(pkg, { recursive: true });
    const t = resolveRuntimeTarget({ moduleDir: pkg, hostedBundle: target });
    expect(t.kind).toBe('bundle');
    expect(t.observerArgs).toEqual([fs.realpathSync(target), 'observe']);
  });

  it('RED: a bundle signed by another key, or bytes that are not the signed ones, are never written', async () => {
    const target = path.join(dir, '.provian', 'agent.js');
    const vf = path.join(dir, '.provian', 'release-version');
    expect((await installHostedBundle(fetchers(BUNDLE, ed25519.utils.randomPrivateKey()), { target, versionFile: vf, publicKeyHex: PUB })).status).toBe('failed');
    expect((await installHostedBundle(fetchers(Buffer.from('tampered')), { target, versionFile: vf, publicKeyHex: PUB })).status).toBe('failed');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('a bundle already in place is left to its own self-update', async () => {
    const target = path.join(dir, 'agent.js');
    fs.writeFileSync(target, 'existing');
    expect(await installHostedBundle(fetchers(), { target, publicKeyHex: PUB })).toEqual({ status: 'present' });
    expect(fs.readFileSync(target, 'utf8')).toBe('existing');
  });
});

describe('moveToHostedBundle — the daemon of a package install', () => {
  it('starts the bundle\'s repair once (re-pointing the service off the npx cache), and not again within the hour', async () => {
    const target = path.join(dir, 'agent.js');
    fs.writeFileSync(target, BUNDLE); // already put there
    const started: string[][] = [];
    let clock = 1_000_000;
    const deps = { fetchers: fetchers(), target, publicKeyHex: PUB, versionFile: path.join(dir, '.version'), marker: path.join(dir, '.move'), nodeBin: '/usr/bin/node', now: () => clock, startRepair: (n: string, b: string) => { started.push([n, b, 'repair']); }, log: () => undefined };
    expect(await moveToHostedBundle(deps)).toBe('repair_started');
    expect(started).toEqual([['/usr/bin/node', target, 'repair']]);
    clock += 60_000;
    expect(await moveToHostedBundle(deps)).toBe('recently_tried');
    clock += 60 * 60 * 1000;
    expect(await moveToHostedBundle(deps)).toBe('repair_started');
  });

  it('RED: with no verified bundle, nothing is started and the package keeps running', async () => {
    const started: string[] = [];
    const out = await moveToHostedBundle({ fetchers: fetchers(Buffer.from('tampered')), target: path.join(dir, 'agent.js'), marker: path.join(dir, '.move'), startRepair: () => { started.push('x'); }, log: () => undefined });
    expect(out).toBe('failed');
    expect(started).toEqual([]);
  });

  it('recovers in the same process after a bad download and a failed repair, respecting the hourly marker', async () => {
    vi.useFakeTimers();
    try {
      const target = path.join(dir, 'agent.js');
      const source = fetchers();
      const fetchBundle = vi.fn(source.fetchBundle).mockResolvedValueOnce(Buffer.from('invalid'));
      const startRepair = vi.fn(async () => {}).mockRejectedValueOnce(new Error('repair failed'));
      const stop = startHostedMoveLoop({
        fetchers: { ...source, fetchBundle }, target, publicKeyHex: PUB,
        marker: path.join(dir, '.move'), versionFile: path.join(dir, '.version'),
        startRepair, log: () => undefined,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(startRepair).not.toHaveBeenCalled();
      expect(fs.existsSync(target)).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fs.readFileSync(target)).toEqual(BUNDLE);
      expect(startRepair).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_599_999);
      expect(startRepair).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(startRepair).toHaveBeenCalledTimes(2);
      // Repair exited zero but the package process survived. Retry next hour.
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(startRepair).toHaveBeenCalledTimes(3);
      stop();
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect(startRepair).toHaveBeenCalledTimes(3);
      expect(fetchBundle).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });

  it('refuses a signed older bundle even if a hosted file already exists', async () => {
    const target = path.join(dir, 'agent.js');
    const versionFile = path.join(dir, '.version');
    fs.writeFileSync(target, 'newer');
    fs.writeFileSync(versionFile, '153');
    const startRepair = vi.fn();
    expect(await moveToHostedBundle({
      fetchers: fetchers(), target, publicKeyHex: PUB, marker: path.join(dir, '.move'),
      versionFile, startRepair, log: () => undefined,
    })).toBe('failed');
    expect(startRepair).not.toHaveBeenCalled();
    expect(fs.readFileSync(target, 'utf8')).toBe('newer');
    expect(fs.readFileSync(versionFile, 'utf8')).toBe('153');
  });

  it('never overlaps checks or reschedules after stopping during a slow fetch', async () => {
    vi.useFakeTimers();
    try {
      let reject!: (e: Error) => void;
      const fetchManifest = vi.fn(() => new Promise<never>((_, fail) => { reject = fail; }));
      const stop = startHostedMoveLoop({
        fetchers: { ...fetchers(), fetchManifest }, target: path.join(dir, 'agent.js'),
        marker: path.join(dir, '.move'), log: () => undefined,
      });
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect(fetchManifest).toHaveBeenCalledTimes(1);
      stop();
      reject(new Error('offline'));
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect(fetchManifest).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('knows a package entry (npm or npx cache) from the hosted bundle, on every platform', () => {
    const npx = '/Users/f/.npm/_npx/5b66c8d93536dd84/node_modules/@provian/agent-sdk/dist/scripts/start-observer.js';
    expect(runsFromPackage(npx, false)).toBe(true);
    expect(runsFromNpxCache(npx)).toBe(true);
    expect(runsFromPackage('C:\\Users\\Pat\\AppData\\Local\\npm-cache\\_npx\\1\\node_modules\\@provian\\agent-sdk\\dist\\scripts\\start-observer.js', false)).toBe(true);
    expect(runsFromPackage('/Users/f/.provian/agent.js', false)).toBe(false);
    expect(runsFromPackage(npx, true)).toBe(false);
  });
});
