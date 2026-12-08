/**
 * `provian update` — what the command decides and says. The trust decision is the signed-release
 * check the observer already runs; these tests drive the command around it with a throwaway key.
 */
import { describe, it, expect } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { canonicalJson } from '../observer/release-signature';
import type { ReleaseManifest, SelfUpdateOutcome } from '../observer/self-update';
import { runUpdate, type UpdateDeps } from './update';
import { BOOTSTRAP_VERBS, MAINTENANCE_HELP } from './bootstrap';
import { sdkUpgradeHint } from '../cli-command';

const SIGNER = ed25519.utils.randomPrivateKey();
const SIGNER_PUB = Buffer.from(ed25519.getPublicKey(SIGNER)).toString('hex');

function release(version: number, key: Uint8Array = SIGNER): { body: unknown; bytes: number } {
  const manifest: ReleaseManifest = { version, issued_at: '2026-12-08T00:00:00.000Z', bundle: { sha256: 'ab'.repeat(32), bytes: 1000 } };
  const signature = Buffer.from(ed25519.sign(new TextEncoder().encode(canonicalJson(manifest)), key)).toString('hex');
  return { body: { manifest, signature }, bytes: 500 };
}

interface World {
  recorded: number;
  running: boolean;
  requests: number;
  applied: number;
  slept: number;
  /** What the running observer does when it sees a request (default: takes the release at once). */
  onRequest: (w: World) => void;
}

function world(over: Partial<World> = {}): World {
  return { recorded: 159, running: true, requests: 0, applied: 0, slept: 0, onRequest: (w) => { w.recorded = 166; }, ...over };
}

function depsFor(w: World, over: Partial<UpdateDeps> = {}): UpdateDeps {
  return {
    hostedBundle: true,
    optedOut: false,
    fetchManifest: async () => release(166),
    readVersion: () => w.recorded,
    observerRunning: () => w.running,
    requestCheck: () => { w.requests += 1; w.onRequest(w); },
    applyHere: async (): Promise<SelfUpdateOutcome> => { w.applied += 1; w.recorded = 166; return { status: 'applied', version: 166 }; },
    sleep: async (ms) => { w.slept += ms; },
    command: (verb) => `provian ${verb}`,
    publicKeyHex: SIGNER_PUB,
    ...over,
  };
}

describe('provian update', () => {
  it('a running observer is asked to update itself, and the command reports the release it moved to', async () => {
    const w = world();
    const result = await runUpdate(depsFor(w));
    expect(result).toEqual({ exitCode: 0, lines: ['Updated from release 159 to release 166. The observer is running on it.'] });
    expect(w.requests).toBe(1);
    expect(w.applied).toBe(0); // the observer did it; the command replaced nothing itself
  });

  it('already on the latest release: says so and asks nothing of the observer', async () => {
    const w = world({ recorded: 166 });
    const result = await runUpdate(depsFor(w));
    expect(result).toEqual({ exitCode: 0, lines: ['Already on the latest release (166).'] });
    expect(w.requests).toBe(0);
    expect(w.applied).toBe(0);
  });

  it('already current with no observer running: also says how to start it', async () => {
    const w = world({ recorded: 166, running: false });
    const result = await runUpdate(depsFor(w));
    expect(result.exitCode).toBe(0);
    expect(result.lines).toEqual(['Already on the latest release (166).', 'The observer is not running. Start it: provian observe --if-not-running']);
  });

  it('no observer running: the release is installed here and runs at the next start', async () => {
    const w = world({ running: false });
    const result = await runUpdate(depsFor(w));
    expect(result).toEqual({ exitCode: 0, lines: ['Release 166 is installed (was 159).', 'The observer is not running. Start it: provian observe --if-not-running'] });
    expect(w.applied).toBe(1);
    expect(w.requests).toBe(0);
  });

  it('RED: an observer that does not take the release is reported as not updated, after the wait, with exit 1', async () => {
    const w = world({ onRequest: () => undefined });
    const result = await runUpdate(depsFor(w, { waitMs: 5_000 }));
    expect(result.exitCode).toBe(1);
    expect(result.lines[0]).toBe('Asked the observer to move to release 166, but it has not done so after 5 seconds.');
    expect(w.slept).toBe(5_000);
    expect(w.applied).toBe(0); // never replaced under a running observer, which would leave it on old code for good
  });

  it('RED: an observer that takes the release and does not come back is exit 1 with the start line', async () => {
    const w = world({ onRequest: (x) => { x.recorded = 166; x.running = false; } });
    // `observerRunning` is read once before the request (true), then after it (false).
    let reads = 0;
    const result = await runUpdate(depsFor(w, { observerRunning: () => (reads++ === 0 ? true : w.running) }));
    expect(result.exitCode).toBe(1);
    expect(result.lines).toEqual(['Release 166 is installed, but the observer did not come back. Start it: provian observe --if-not-running']);
  });

  it('RED: a release signed by another key is refused and nothing is asked or installed', async () => {
    for (const running of [true, false]) {
      const w = world({ running });
      const other = ed25519.utils.randomPrivateKey();
      const result = await runUpdate(depsFor(w, { fetchManifest: async () => release(166, other) }));
      expect(result).toEqual({ exitCode: 1, lines: ['The release on offer was refused (bad_signature). Nothing was changed.'] });
      expect(w.requests).toBe(0);
      expect(w.applied).toBe(0);
    }
  });

  it('RED: self-update turned off on the machine is respected', async () => {
    const w = world();
    const result = await runUpdate(depsFor(w, { optedOut: true }));
    expect(result.exitCode).toBe(1);
    expect(result.lines[0]).toContain('self-update is turned off on this machine (PROVIAN_SELF_UPDATE=0)');
    expect(w.requests).toBe(0);
    expect(w.applied).toBe(0);
  });

  it('RED: a package install, an unreachable channel, a release mid-publish and a failed install each change nothing and exit 1', async () => {
    const pkg = world();
    const fromPackage = await runUpdate(depsFor(pkg, { hostedBundle: false, command: (verb) => `npx @provian/agent-sdk@latest ${verb}` }));
    expect(fromPackage).toEqual({ exitCode: 1, lines: ['This install runs from the npm package, which cannot update itself.', 'Move it onto the self-updating runtime: npx @provian/agent-sdk@latest repair'] });
    expect(pkg.requests + pkg.applied).toBe(0);

    const down = world();
    const unreachable = await runUpdate(depsFor(down, { fetchManifest: async () => { throw new Error('ECONNREFUSED'); } }));
    expect(unreachable).toEqual({ exitCode: 1, lines: ['Could not read the release channel (ECONNREFUSED). Nothing was changed.'] });
    expect(down.requests + down.applied).toBe(0);

    const mid = world();
    expect((await runUpdate(depsFor(mid, { fetchManifest: async () => ({ body: null, bytes: 0, pending: true }) }))).exitCode).toBe(1);
    expect(mid.requests + mid.applied).toBe(0);

    const failing = world({ running: false });
    const failed = await runUpdate(depsFor(failing, { applyHere: async () => ({ status: 'rejected', reason: 'bundle_hash_mismatch' }) }));
    expect(failed).toEqual({ exitCode: 1, lines: ['Release 166 was not installed (bundle_hash_mismatch). Nothing was changed.'] });
  });

  it('the verb is one the bundle runs and lists, and the "newer version" notice names it, never the install line', () => {
    expect(BOOTSTRAP_VERBS).toContain('update');
    expect(MAINTENANCE_HELP.filter((m) => m.verb === 'update')).toHaveLength(1);
    expect(sdkUpgradeHint(true, 'linux')).toContain('"$HOME/.provian/bin/provian" update');
    expect(sdkUpgradeHint(true, 'linux')).not.toMatch(/install line/);
  });
});
