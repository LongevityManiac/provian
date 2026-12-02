/**
 * A first install runs the bundle only after the release manifest is signed by the key written
 * into the installer, and the bundle's length and sha256 match that manifest: the same check the
 * daemon makes on every update. These run the real verifier with the real Node, and the real
 * static installer under a real shell against a stand-in relay.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  INSTALL_RELEASE_PUBLIC_KEY,
  VERIFY_EXIT_REFUSED,
  VERIFY_EXIT_RETRY,
  releaseVerifierJs,
  verifiedBundleFetchPs,
  verifiedBundleFetchSh,
} from './signed-release-install';
import { buildStaticInstallSh, NO_MODE_LINES } from './static-installer';
import { AGENT_BOOTSTRAP_CODE_CHECK_ROUTE } from './agent-bootstrap-script';
import { BOOTSTRAP_NODE_VERSION } from './bootstrap-node-ensure';
import {
  SHIM_SLEEP,
  manifestFor,
  newReleaseKey,
  shimCurl,
  shimNode,
  signEnvelope,
  withReleaseKey,
} from '../__test-helpers__/signed-release-fixture';

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-signed-install-'));
afterAll(() => fs.rmSync(WORK, { recursive: true, force: true }));

const KEY = newReleaseKey();
const OTHER_KEY = newReleaseKey();
const BUNDLE_BYTES = Buffer.from('console.log("the provian bundle");\n');
const OTHER_BUNDLE_BYTES = Buffer.from('console.log("someone else\'s code");\n');

function file(name: string, contents: string | Buffer): string {
  const p = path.join(WORK, name);
  fs.writeFileSync(p, contents);
  return p;
}

const VERIFIER = file('verify-release.cjs', releaseVerifierJs(KEY.publicKeyHex));
const BUNDLE = file('agent.js', BUNDLE_BYTES);
const OTHER_BUNDLE = file('other-agent.js', OTHER_BUNDLE_BYTES);
const GOOD = file('good.json', signEnvelope(manifestFor(BUNDLE_BYTES), KEY));
const OTHER_SIGNER = file('other-signer.json', signEnvelope(manifestFor(BUNDLE_BYTES), OTHER_KEY));
const SIGNED_FOR_OTHER_BUNDLE = file('other-bundle.json', signEnvelope(manifestFor(OTHER_BUNDLE_BYTES), KEY));

function verify(manifest: string, bundle: string, installed?: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [VERIFIER, manifest, bundle, ...(installed ? [installed] : [])], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('the release verifier', () => {
  it('accepts a manifest signed by its key that names exactly these bundle bytes, and prints the version', () => {
    const r = verify(GOOD, BUNDLE);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('7');
  });

  it('RED: a manifest signed by any other key is refused', () => {
    const r = verify(OTHER_SIGNER, BUNDLE);
    expect(r.status).toBe(VERIFY_EXIT_REFUSED);
    expect(r.stderr).toContain('not signed by the Provian release key');
  });

  it('RED: a valid signature over a different bundle does not admit these bytes', () => {
    const r = verify(SIGNED_FOR_OTHER_BUNDLE, BUNDLE);
    expect(r.status).toBe(VERIFY_EXIT_RETRY);
    expect(r.stderr).toContain('not the one the signed release names');
    expect(r.stdout).toBe('');
  });

  it('RED: the right manifest with other bundle bytes is not admitted', () => {
    expect(verify(GOOD, OTHER_BUNDLE).status).toBe(VERIFY_EXIT_RETRY);
  });

  it('RED: a signed manifest changed after signing (a field edited) is refused', () => {
    const env = JSON.parse(fs.readFileSync(GOOD, 'utf8')) as { manifest: { version: number }; signature: string };
    env.manifest.version = 8;
    expect(verify(file('edited.json', JSON.stringify(env)), BUNDLE).status).toBe(VERIFY_EXIT_REFUSED);
  });

  it('a release older than the one the machine runs is refused; the same one is a repair', () => {
    expect(verify(GOOD, BUNDLE, '9').status).toBe(VERIFY_EXIT_REFUSED);
    expect(verify(GOOD, BUNDLE, '7').status).toBe(0);
  });

  it('a manifest that did not arrive whole is fetched again, never trusted', () => {
    expect(verify(file('cut.json', '{"manifest":{"vers'), BUNDLE).status).toBe(VERIFY_EXIT_RETRY);
    expect(verify(path.join(WORK, 'missing.json'), BUNDLE).status).toBe(VERIFY_EXIT_RETRY);
  });

  it('the shipped verifier carries the pinned key and only it', () => {
    const shipped = releaseVerifierJs();
    expect(shipped).toContain(`var RELEASE_KEY = '${INSTALL_RELEASE_PUBLIC_KEY}';`);
    expect(shipped.match(/[0-9a-f]{64}/g)).toEqual([INSTALL_RELEASE_PUBLIC_KEY]);
    expect(() => releaseVerifierJs('not-a-key')).toThrow();
  });

  it('the pinned key is the one every daemon pins for its updates', () => {
    const sdk = fs.readFileSync(path.resolve(__dirname, '../../../provian-agent-sdk/src/observer/release-signature.ts'), 'utf8');
    expect(sdk).toContain(`export const RELEASE_PUBLIC_KEY = '${INSTALL_RELEASE_PUBLIC_KEY}';`);
  });

  it('RED control: another key is not found in the SDK', () => {
    const sdk = fs.readFileSync(path.resolve(__dirname, '../../../provian-agent-sdk/src/observer/release-signature.ts'), 'utf8');
    expect(sdk).not.toContain(`export const RELEASE_PUBLIC_KEY = '${OTHER_KEY.publicKeyHex}';`);
  });
});

describe('the fetch-and-check step, as each installer carries it', () => {
  it('sh: nothing is moved into place or run before the check', () => {
    const sh = verifiedBundleFetchSh();
    const check = sh.indexOf('node "$RELEASE_WORK/verify-release.cjs"');
    expect(check).toBeGreaterThan(0);
    expect(sh.indexOf('mv -f "$RELEASE_WORK/agent.js" "$BUNDLE"')).toBeGreaterThan(check);
    expect(sh).toContain('RELEASE_WORK=$(mktemp -d');
  });

  it('PowerShell: nothing is moved into place before the check', () => {
    const ps = verifiedBundleFetchPs();
    const check = ps.indexOf('& node $releaseVerifier');
    expect(check).toBeGreaterThan(0);
    expect(ps.indexOf('Move-Item -Force -Path $releaseBundle -Destination $bundle')).toBeGreaterThan(check);
    expect(ps).toContain(`var RELEASE_KEY = '${INSTALL_RELEASE_PUBLIC_KEY}';`);
  });
});

// ── The static installer, run for real ─────────────────────────────────────────────────────

interface Run { status: number | null; stderr: string; home: string[]; nodeRan: string | null; npxRan: string | null; releaseVersion: string | null }

function walk(dir: string, root: string = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return [path.relative(root, full), ...(e.isDirectory() ? walk(full, root) : [])];
  });
}

function runInstaller(opts: {
  env: Record<string, string>;
  manifest?: string;
  bundle?: string;
  /** Keep the pinned production key in the script (the rig's release is signed by KEY). */
  pinnedKey?: boolean;
  installedVersion?: string;
  bareMachine?: boolean;
}): Run {
  const rig = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-static-rig-'));
  try {
    const home = path.join(rig, 'home');
    const bin = path.join(rig, 'bin');
    fs.mkdirSync(home);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'curl'), shimCurl(AGENT_BOOTSTRAP_CODE_CHECK_ROUTE), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'node'), shimNode(BOOTSTRAP_NODE_VERSION), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'sleep'), SHIM_SLEEP, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'npx'), '#!/bin/sh\nprintf "%s %s" "$PROVIAN_SETUP_TOKEN" "$*" > "$RIG_NPX_RAN"\n', { mode: 0o755 });
    if (!opts.bareMachine) {
      fs.mkdirSync(path.join(home, '.provian', 'node', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(home, '.provian', 'node', 'bin', 'node'), shimNode(BOOTSTRAP_NODE_VERSION), { mode: 0o755 });
    }
    if (opts.installedVersion) fs.writeFileSync(path.join(home, '.provian', 'release-version'), `${opts.installedVersion}\n`);
    const script = opts.pinnedKey ? buildStaticInstallSh() : withReleaseKey(buildStaticInstallSh(), KEY.publicKeyHex);
    const nodeRan = path.join(rig, 'node-ran');
    const npxRan = path.join(rig, 'npx-ran');
    const r = spawnSync('sh', [], {
      input: script,
      encoding: 'utf8',
      env: {
        HOME: home,
        PATH: `${bin}:/usr/bin:/bin`,
        RIG_LOG: path.join(rig, 'curl.log'),
        RIG_NODE_RAN: nodeRan,
        RIG_NPX_RAN: npxRan,
        RIG_BUNDLE: opts.bundle ?? BUNDLE,
        RIG_MANIFEST: opts.manifest ?? GOOD,
        RIG_REAL_NODE: process.execPath,
        RIG_CODE_STATUS: '200',
        ...opts.env,
      },
    });
    const versionFile = path.join(home, '.provian', 'release-version');
    return {
      status: r.status,
      stderr: r.stderr,
      home: walk(home).filter((p) => !p.startsWith(path.join('.provian', 'node'))),
      nodeRan: fs.existsSync(nodeRan) ? fs.readFileSync(nodeRan, 'utf8').split(rig).join('<rig>').trim() : null,
      npxRan: fs.existsSync(npxRan) ? fs.readFileSync(npxRan, 'utf8') : null,
      releaseVersion: fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8').trim() : null,
    };
  } finally {
    fs.rmSync(rig, { recursive: true, force: true });
  }
}

const CODE = 'PROV-ABCD-2345';
const HEX = 'a1'.repeat(32);
const REFUSED = 'The Provian setup bundle is not a release signed by Provian. Setup stopped for safety and nothing was run.';

/** A refused install leaves no bundle and starts nothing. */
function expectNothingRan(run: Run): void {
  expect(run.status).toBe(1);
  expect(run.nodeRan).toBeNull();
  expect(run.home).not.toContain(path.join('.provian', 'agent.js'));
  expect(run.home.filter((p) => p.includes('.install.'))).toEqual([]);
}

describe('install.sh connecting an agent', () => {
  it('a release signed by the key in the installer runs: bundle in place, version recorded, code by env', () => {
    const run = runInstaller({ env: { PROVIAN_CONNECTION_TOKEN: CODE } });
    expect(run.status).toBe(0);
    expect(run.nodeRan).toBe(`${CODE} https://api.provian.ai <rig>/home/.provian/agent.js`);
    expect(run.releaseVersion).toBe('7');
    expect(run.home.filter((p) => p.includes('.install.'))).toEqual([]);
  });

  it('RED: a manifest signed by another key is refused before anything runs', () => {
    const run = runInstaller({ env: { PROVIAN_CONNECTION_TOKEN: CODE }, manifest: OTHER_SIGNER });
    expectNothingRan(run);
    expect(run.stderr).toContain(REFUSED);
  });

  it('RED: a valid signature over a different bundle is refused before anything runs', () => {
    const run = runInstaller({ env: { PROVIAN_CONNECTION_TOKEN: CODE }, manifest: SIGNED_FOR_OTHER_BUNDLE });
    expectNothingRan(run);
    expect(run.stderr).toContain('Could not download a Provian release this installer could verify, so nothing was run.');
  });

  it('RED: the right manifest with a substituted bundle is refused before anything runs', () => {
    expectNothingRan(runInstaller({ env: { PROVIAN_CONNECTION_TOKEN: CODE }, bundle: OTHER_BUNDLE }));
  });

  it('RED: the key that decides is the one in the file: the shipped key refuses a release signed by another', () => {
    const run = runInstaller({ env: { PROVIAN_CONNECTION_TOKEN: CODE }, pinnedKey: true });
    expectNothingRan(run);
    expect(run.stderr).toContain(REFUSED);
  });

  it('no manifest at all (the relay withholds it) is no install', () => {
    expectNothingRan(runInstaller({ env: { PROVIAN_CONNECTION_TOKEN: CODE }, manifest: path.join(WORK, 'none.json') }));
  });

  it('a release older than the one this machine already runs is refused', () => {
    const run = runInstaller({ env: { PROVIAN_CONNECTION_TOKEN: CODE }, installedVersion: '9' });
    expect(run.status).toBe(1);
    expect(run.nodeRan).toBeNull();
    expect(run.releaseVersion).toBe('9');
  });
});

describe('install.sh in its other modes', () => {
  it('a device for an agent: the same check, then the bundle with the token by env', () => {
    const run = runInstaller({ env: { PROVIAN_AGENT_DEVICE_TOKEN: HEX, PROVIAN_DEVICE_NAME: 'build box' } });
    expect(run.status).toBe(0);
    expect(run.nodeRan).toBe(`${HEX} https://api.provian.ai <rig>/home/.provian/agent.js`);
  });

  it('RED: a device for an agent runs nothing when the release is signed by another key', () => {
    expectNothingRan(runInstaller({ env: { PROVIAN_AGENT_DEVICE_TOKEN: HEX }, manifest: OTHER_SIGNER }));
  });

  it('this computer: the same check, then the verified bundle\'s register-device with the token by env', () => {
    const run = runInstaller({ env: { PROVIAN_SETUP_TOKEN: HEX } });
    expect(run.status).toBe(0);
    expect(run.nodeRan).toBe(`${HEX} https://api.provian.ai <rig>/home/.provian/agent.js register-device --yes --skip-llm-session-consent`);
    expect(run.releaseVersion).toBe('7');
    expect(run.npxRan).toBeNull();
  });

  it('RED: this computer runs nothing, from the bundle or a registry, when the release is signed by another key', () => {
    const run = runInstaller({ env: { PROVIAN_SETUP_TOKEN: HEX }, manifest: OTHER_SIGNER });
    expectNothingRan(run);
    expect(run.stderr).toContain(REFUSED);
    expect(run.npxRan).toBeNull();
  });

  it('RED: this computer runs nothing when the bundle is not the one the signed release names', () => {
    const run = runInstaller({ env: { PROVIAN_SETUP_TOKEN: HEX }, bundle: OTHER_BUNDLE });
    expectNothingRan(run);
    expect(run.npxRan).toBeNull();
  });

  it('restore: the bundle is checked first, and with no terminal for the hidden prompt nothing runs', () => {
    const run = runInstaller({ env: { PROVIAN_RESTORE_WALLET_ID: 'wallet_aw_abc' } });
    expect(run.status).toBe(1);
    expect(run.nodeRan).toBeNull();
    expect(run.stderr).toContain('run this in a terminal');
    expect(run.releaseVersion).toBe('7');
  });

  it('RED: restore runs nothing when the release is signed by another key', () => {
    const run = runInstaller({ env: { PROVIAN_RESTORE_WALLET_ID: 'wallet_aw_abc' }, manifest: OTHER_SIGNER });
    expectNothingRan(run);
    expect(run.stderr).toContain(REFUSED);
  });

  it.each([
    ['nothing set', {}],
    ['two modes at once', { PROVIAN_CONNECTION_TOKEN: CODE, PROVIAN_SETUP_TOKEN: HEX }],
  ])('%s: says what to set, writes nothing', (_label, env) => {
    const run = runInstaller({ env, bareMachine: true });
    expect(run.status).toBe(1);
    expect(run.home).toEqual([]);
    for (const line of NO_MODE_LINES) expect(run.stderr).toContain(line);
  });

  it.each([
    ['a malformed code', { PROVIAN_CONNECTION_TOKEN: 'PROV-AB0D-2345' }],
    ['shell syntax in a code', { PROVIAN_CONNECTION_TOKEN: 'PROV-$(id)-AAAA' }],
    ['a short setup token', { PROVIAN_SETUP_TOKEN: 'abc' }],
    ['a wallet id with a quote', { PROVIAN_RESTORE_WALLET_ID: "w'x" }],
    ['a relay over http', { PROVIAN_CONNECTION_TOKEN: CODE, PROVIAN_RELAY_URL: 'http://api.provian.ai' }],
    ['a relay with a path', { PROVIAN_CONNECTION_TOKEN: CODE, PROVIAN_RELAY_URL: 'https://x.example/evil' }],
  ])('%s is refused before anything is written', (_label, env) => {
    const run = runInstaller({ env, bareMachine: true });
    expect(run.status).toBe(1);
    expect(run.home).toEqual([]);
    expect(run.nodeRan).toBeNull();
  });
});
