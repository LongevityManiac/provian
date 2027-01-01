/**
 * `repair` on a machine set up through npm or npx: the service and hook move onto the signed hosted
 * runtime in ~/.provian/agent.js. Nothing is written unless the runtime's signature and bytes verify.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { canonicalJson } from './observer/release-signature';
import type { ReleaseManifest } from './observer/self-update';
import type { ReleaseFetchers } from './observer/hosted-runtime';
import { takePackageParentCheck, bakedNeedsHostedBundle, repairInstall, renderRepairOutcome, runsPackageObserver } from './repair-install';

const KEY = ed25519.utils.randomPrivateKey();
const PUB = Buffer.from(ed25519.getPublicKey(KEY)).toString('hex');
const BUNDLE = Buffer.from('#!/usr/bin/env node\nconsole.log("signed bundle");\n');

function fetchers(bytes: Buffer = BUNDLE): ReleaseFetchers {
  const manifest: ReleaseManifest = { version: 153, issued_at: '2026-12-02T00:00:00.000Z', bundle: { sha256: createHash('sha256').update(BUNDLE).digest('hex'), bytes: BUNDLE.length } };
  const signature = Buffer.from(ed25519.sign(new TextEncoder().encode(canonicalJson(manifest)), KEY)).toString('hex');
  const body = { manifest, signature };
  return { fetchManifest: async () => ({ body, bytes: JSON.stringify(body).length }), fetchBundle: async () => bytes };
}

const plist = (args: string[]): string => `<key>ProgramArguments</key>\n  <array>\n${['/usr/local/bin/node', ...args].map((a) => `    <string>${a}</string>`).join('\n')}\n  </array>\n`;

let dir: string;
let plistPath: string;
let target: string;
const NPX_GONE = '/nonexistent/.npm/_npx/5b66c8d93536dd84/node_modules/@provian/agent-sdk/dist/scripts/start-observer.js';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-repair-'));
  plistPath = path.join(dir, 'ai.provian.observer.plist');
  fs.writeFileSync(plistPath, plist([NPX_GONE]));
  target = path.join(dir, '.provian', 'agent.js');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function deps(f: ReleaseFetchers, installed: Array<{ command: string; args: string[] }>, restarted: Array<{ command: string; args: string[] }> = []) {
  return {
    restartService: (o: { entrypoint?: { command: string; args: string[] } }) => { restarted.push(o.entrypoint!); return { method: 'launchd' }; },
    serviceArtifacts: [plistPath],
    installService: (o: { entrypoint?: { command: string; args: string[] } }) => {
      installed.push(o.entrypoint!);
      fs.writeFileSync(plistPath, plist(o.entrypoint!.args));
      return { method: 'launchd' };
    },
    installGlobalHook: () => ({ hookPath: path.join(dir, 'hooks', 'post-commit'), action: 'updated', merged: [] }),
    otlpPort: 4318,
    execPath: '/usr/local/bin/node',
    removeGrokHooks: () => 'absent' as const,
    enableOtel: () => ({ changed: false, reason: 'no_config' as const }),
    artifacts: [plistPath],
    hostedBundle: { fetchers: async () => f, target, publicKeyHex: PUB, versionFile: path.join(dir, '.provian', 'release-version') },
  };
}

describe('repair moves a package install onto the signed hosted runtime', () => {
  it('a service pointing at a missing npx-cache path is re-pointed at the verified bundle, and every baked path resolves', async () => {
    const installed: Array<{ command: string; args: string[] }> = [];
    const out = await repairInstall(deps(fetchers(), installed) as never);
    expect(out.refused).toBeUndefined();
    expect(fs.readFileSync(target)).toEqual(BUNDLE);
    expect(installed).toEqual([{ command: '/usr/local/bin/node', args: [fs.realpathSync(target), 'observe'] }]);
    expect(fs.readFileSync(plistPath, 'utf8')).not.toContain('_npx');
    expect(out.runtimeKind).toBe('bundle');
    expect(out.stillBroken).toEqual([]);
    expect(renderRepairOutcome(out).exitCode).toBe(0);
  });

  it('RED: a tampered bundle writes nothing and re-points nothing; repair reports it and exits 1', async () => {
    const installed: Array<{ command: string; args: string[] }> = [];
    const out = await repairInstall(deps(fetchers(Buffer.from('tampered')), installed) as never);
    expect(out.refused).toContain('could not be installed or verified');
    expect(fs.existsSync(target)).toBe(false);
    expect(installed).toEqual([]);
    expect(fs.readFileSync(plistPath, 'utf8')).toContain(NPX_GONE);
    expect(out.stillBroken).toEqual([NPX_GONE]);
    expect(renderRepairOutcome(out).exitCode).toBe(1);
  });

  it('RED: a release channel that cannot be reached changes nothing', async () => {
    const installed: Array<{ command: string; args: string[] }> = [];
    const d = deps(fetchers(), installed);
    const out = await repairInstall({ ...d, hostedBundle: { ...d.hostedBundle, fetchers: async () => { throw new Error('offline'); } } } as never);
    expect(out.refused).toBeDefined();
    expect(installed).toEqual([]);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('a present bundle that is not the signed release\'s bytes is replaced by the verified ones', async () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'stale or damaged');
    const installed: Array<{ command: string; args: string[] }> = [];
    const out = await repairInstall(deps(fetchers(), installed) as never);
    expect(out.refused).toBeUndefined();
    expect(fs.readFileSync(target)).toEqual(BUNDLE);
    expect(installed).toHaveLength(1);
  });

  it('which baked paths need the hosted runtime', () => {
    const exists = { exists: (p: string) => p.endsWith('agent.js') || p.endsWith('present.js'), isDir: () => false, realpath: (p: string) => p };
    expect(bakedNeedsHostedBundle([NPX_GONE], exists)).toBe(true);
    expect(bakedNeedsHostedBundle(['/usr/lib/node_modules/@provian/agent-sdk/dist/scripts/start-observer.js'], { ...exists, exists: () => true })).toBe(true);
    expect(bakedNeedsHostedBundle(['C:\\Users\\Pat\\AppData\\Local\\npm-cache\\_npx\\1\\node_modules\\@provian\\agent-sdk\\dist\\scripts\\start-observer.js'], { ...exists, exists: () => true })).toBe(true);
    expect(bakedNeedsHostedBundle(['/Users/a/.provian/agent.js'], exists)).toBe(false);
    expect(bakedNeedsHostedBundle(['/opt/gone/present-not.js'], exists)).toBe(true);
    expect(bakedNeedsHostedBundle([], exists)).toBe(true);
  });

  it('a repair that re-points the service restarts it on the new target (so the running package daemon is replaced); one that changes nothing does not', async () => {
    const installed: Array<{ command: string; args: string[] }> = [];
    const restarted: Array<{ command: string; args: string[] }> = [];
    const first = await repairInstall(deps(fetchers(), installed, restarted) as never);
    expect(first.refused).toBeUndefined();
    expect(restarted).toEqual([{ command: '/usr/local/bin/node', args: [fs.realpathSync(target), 'observe'] }]);
    expect(first.notes.join(' ')).toContain('restarted');
    // RED control: the same repair again finds the service already on the bundle and restarts nothing.
    const again = await repairInstall(deps(fetchers(), installed, restarted) as never);
    expect(again.refused).toBeUndefined();
    expect(installed).toHaveLength(2);
    expect(restarted).toHaveLength(1);
  });

  it('a refused repair never restarts anything', async () => {
    const restarted: Array<{ command: string; args: string[] }> = [];
    await repairInstall(deps(fetchers(Buffer.from('tampered')), [], restarted) as never);
    expect(restarted).toEqual([]);
  });

  describe('under cron or no supervisor (no systemd user manager), where a new crontab line leaves the running daemon alone', () => {
    const NPX_DAEMON = ['/usr/bin/node', '/home/u/.npm/_npx/5b66/node_modules/@provian/agent-sdk/dist/scripts/start-observer.js'].join('\0') + '\0';
    const BUNDLE_DAEMON = ['/usr/bin/node', '/home/u/.provian/agent.js', 'observe'].join('\0') + '\0';
    const cronDeps = (running: string | null, restarted: unknown[], method = 'cron') => {
      const d = deps(fetchers(), [], restarted as Array<{ command: string; args: string[] }>);
      return {
        ...d,
        // The crontab is not one of the service files: nothing there changes.
        installService: () => ({ method }),
        serviceArtifacts: [path.join(dir, 'no-such-unit')],
        runningObserverCommand: () => running,
      };
    };

    it('a running package (npx) daemon is replaced: the repair restarts the service on the bundle', async () => {
      const restarted: unknown[] = [];
      const out = await repairInstall(cronDeps(NPX_DAEMON, restarted) as never);
      expect(out.refused).toBeUndefined();
      expect(restarted).toEqual([{ command: '/usr/local/bin/node', args: [fs.realpathSync(target), 'observe'] }]);
      const detached: unknown[] = [];
      await repairInstall(cronDeps(NPX_DAEMON, detached, 'detached') as never);
      expect(detached).toHaveLength(1);
    });

    it('consumes the marker and checks the caller against the actual observer at handoff', () => {
      const env = { PROVIAN_MOVE_PARENT: '302' };
      let owner: number | null = 302;
      const check = takePackageParentCheck(() => owner, env, () => 302);
      expect(env).toEqual({});
      expect(check()).toBe(true);
      owner = 304;
      expect(check()).toBe(false);
      owner = null;
      expect(check()).toBe(false);
      expect(takePackageParentCheck(() => 302, {}, () => 302)()).toBe(false);
      expect(takePackageParentCheck(() => 302, { PROVIAN_MOVE_PARENT: '302' }, () => 304)()).toBe(false);
    });

    it('retries a supervised handoff only while the calling package observer is still running', async () => {
      const restarted: unknown[] = [];
      for (const alive of [true, false]) {
        await repairInstall({ ...cronDeps(null, restarted, 'systemd'), packageParentRunning: () => alive } as never);
        expect(restarted).toHaveLength(1);
      }
    });

    it('RED: a daemon already on the bundle, or none running, is left alone', async () => {
      const restarted: unknown[] = [];
      await repairInstall(cronDeps(BUNDLE_DAEMON, restarted) as never);
      await repairInstall(cronDeps(null, restarted) as never);
      // Under a supervisor whose definition did not change, the running daemon is not touched either.
      await repairInstall(cronDeps(NPX_DAEMON, restarted, 'systemd') as never);
      expect(restarted).toEqual([]);
    });

    it('a package daemon is told by its command line, never its name', () => {
      expect(runsPackageObserver(NPX_DAEMON)).toBe(true);
      expect(runsPackageObserver('/usr/bin/node /usr/lib/node_modules/@provian/agent-sdk/dist/scripts/start-observer.js')).toBe(true);
      expect(runsPackageObserver(BUNDLE_DAEMON)).toBe(false);
      expect(runsPackageObserver('provian-observer\0')).toBe(false);
      expect(runsPackageObserver(null)).toBe(false);
    });
  });
});
