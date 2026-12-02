/**
 * Tests for device-bootstrap-script — the "Connect a computer" one-liners
 * (macOS/Linux sh + Windows PowerShell) and the hosted scripts they return.
 *
 * Negative-control doctrine (run contract): every guard here is exercised with
 * BOTH a passing and a deliberately-violating input, so no assertion can pass
 * vacuously. The token validator, the builders' throw-on-bad-token, and the
 * https-origin guard each have their RED case recorded alongside the GREEN one.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildDeviceBootstrapCommand,
  buildDeviceBootstrapCommandWindows,
  buildDeviceBootstrapScript,
  buildDeviceBootstrapPowershell,
  isValidDeviceSetupTokenFormat,
  DEVICE_BOOTSTRAP_SCRIPT_ROUTE,
  BOOTSTRAP_NODE_VERSION,
} from './device-bootstrap-script';
import { AGENT_BOOTSTRAP_CODE_CHECK_ROUTE } from './agent-bootstrap-script';
import { INSTALL_RELEASE_PUBLIC_KEY } from './signed-release-install';
import {
  SHIM_SLEEP,
  manifestFor,
  newReleaseKey,
  shimCurl,
  shimNode,
  signEnvelope,
  withReleaseKey,
} from '../__test-helpers__/signed-release-fixture';

// A real-shape token: 64 lowercase hex chars (crypto.randomBytes(32).toString('hex')).
const VALID_TOKEN = 'a'.repeat(64);
const RELAY = 'https://api.provian.ai';

// PowerShell syntax check — self-activates wherever `pwsh` exists (a CI runner,
// or a dev box with `brew install powershell`), and skips cleanly otherwise so
// no environment is forced to have it.
function hasPwsh(): boolean {
  try {
    return spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'],
      { encoding: 'utf8' }).status === 0;
  } catch { return false; }
}
function pwshParseErrors(script: string): number {
  const file = path.join(os.tmpdir(), `provian-ps-${Math.abs(hashCode(script))}.ps1`);
  fs.writeFileSync(file, script);
  try {
    const res = spawnSync('pwsh', ['-NoProfile', '-Command',
      `$e=@(); [void][System.Management.Automation.Language.Parser]::ParseFile('${file}',[ref]$null,[ref]$e); exit $e.Count`],
      { encoding: 'utf8' });
    return res.status ?? -1;
  } finally { try { fs.unlinkSync(file); } catch { /* ok */ } }
}
function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; }
  return h;
}
const pwshIt = hasPwsh() ? it : it.skip;

/** True when a script would fetch a package from a registry and run it (npx, npm exec, @latest). */
const runsRegistryCode = (text: string): boolean => /\bnpx\b|\bnpm (exec|install|i)\b|@latest\b/.test(text);

describe('registry check (the guard the script assertions below use)', () => {
  it('RED control: an npx line is found in sh and PowerShell form', () => {
    expect(runsRegistryCode('npx -y @provian/agent-sdk@latest register-device --yes')).toBe(true);
    expect(runsRegistryCode("& npx -y '@provian/agent-sdk@latest' register-device")).toBe(true);
    expect(runsRegistryCode('npm exec @provian/agent-sdk register-device')).toBe(true);
  });

  it('a plain node run of the bundle is not registry code', () => {
    expect(runsRegistryCode('node "$BUNDLE" register-device --yes')).toBe(false);
  });
});

describe('isValidDeviceSetupTokenFormat', () => {
  it('accepts a 64-char lowercase hex token', () => {
    expect(isValidDeviceSetupTokenFormat(VALID_TOKEN)).toBe(true);
    expect(isValidDeviceSetupTokenFormat('0123456789abcdef'.repeat(4))).toBe(true);
  });

  // RED controls — each MUST be rejected, or the guard is meaningless.
  it.each([
    ['too short (63)', 'a'.repeat(63)],
    ['too long (65)', 'a'.repeat(65)],
    ['uppercase hex', 'A'.repeat(64)],
    ['non-hex char', `${'a'.repeat(63)}g`],
    ['empty string', ''],
    ['whitespace-padded', ` ${'a'.repeat(64)} `],
  ])('rejects %s', (_label, bad) => {
    expect(isValidDeviceSetupTokenFormat(bad)).toBe(false);
  });

  it.each([[undefined], [null], [12345], [{}], [['a']]])(
    'rejects non-string %p',
    (bad) => {
      expect(isValidDeviceSetupTokenFormat(bad as unknown)).toBe(false);
    },
  );
});

describe('buildDeviceBootstrapCommand (macOS/Linux)', () => {
  it('runs the website\'s static installer with the token in the environment, never the URL', () => {
    const cmd = buildDeviceBootstrapCommand({ token: VALID_TOKEN, relayUrl: RELAY });
    expect(cmd).toBe(`curl -fsSL https://provian.ai/install.sh | PROVIAN_SETUP_TOKEN=${VALID_TOKEN} sh`);
    expect(cmd).not.toContain(DEVICE_BOOTSTRAP_SCRIPT_ROUTE);
  });

  it('a relay other than the default rides PROVIAN_RELAY_URL; a trailing slash is dropped', () => {
    expect(buildDeviceBootstrapCommand({ token: VALID_TOKEN, relayUrl: `${RELAY}/` }))
      .toBe(`curl -fsSL https://provian.ai/install.sh | PROVIAN_SETUP_TOKEN=${VALID_TOKEN} sh`);
    expect(buildDeviceBootstrapCommand({ token: VALID_TOKEN, relayUrl: 'https://staging.example/' }))
      .toBe(`curl -fsSL https://provian.ai/install.sh | PROVIAN_SETUP_TOKEN=${VALID_TOKEN} PROVIAN_RELAY_URL=https://staging.example sh`);
  });

  it('throws on an invalid token', () => {
    expect(() => buildDeviceBootstrapCommand({ token: 'nope', relayUrl: RELAY })).toThrow();
  });

  it.each([
    ['http origin', 'http://api.provian.ai'],
    ['origin with a path', 'https://api.provian.ai/x'],
    ['origin with a query', 'https://api.provian.ai/?a=b'],
  ])('throws on %s', (_label, relay) => {
    expect(() => buildDeviceBootstrapCommand({ token: VALID_TOKEN, relayUrl: relay })).toThrow();
  });
});

describe('buildDeviceBootstrapCommandWindows (PowerShell one-liner)', () => {
  it('runs the website\'s static PowerShell installer with the token in the environment, never the URL', () => {
    const cmd = buildDeviceBootstrapCommandWindows({ token: VALID_TOKEN, relayUrl: RELAY });
    expect(cmd).toBe(`$env:PROVIAN_SETUP_TOKEN='${VALID_TOKEN}'; irm https://provian.ai/install.ps1 | iex`);
  });

  it('throws on an invalid token or non-https relay', () => {
    expect(() => buildDeviceBootstrapCommandWindows({ token: 'nope', relayUrl: RELAY })).toThrow();
    expect(() => buildDeviceBootstrapCommandWindows({ token: VALID_TOKEN, relayUrl: 'http://x' })).toThrow();
  });
});

describe('buildDeviceBootstrapScript (sh)', () => {
  const script = buildDeviceBootstrapScript({ token: VALID_TOKEN, relayUrl: RELAY });

  it('produces a script the real shell parser accepts (sh -n)', () => {
    // Strongest control: any syntax error in the composed prelude fails sh -n,
    // where a hand-written string assertion would pass over a broken script.
    const res = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
    if (res.status !== 0) console.error(res.stderr);
    expect(res.status).toBe(0);
  });

  it('is a POSIX sh script with the token and relay baked in', () => {
    expect(script.startsWith('#!/bin/sh')).toBe(true);
    expect(script).toContain(`SETUP_TOKEN='${VALID_TOKEN}'`);
    expect(script).toContain(`RELAY_URL='${RELAY}'`);
    expect(script).toContain(`NODE_VERSION='${BOOTSTRAP_NODE_VERSION}'`);
  });

  it('passes the one-time token by ENV, never as an argv flag', () => {
    expect(script).toContain('PROVIAN_SETUP_TOKEN="$SETUP_TOKEN"');
    expect(script).not.toContain('--token');
    expect(script).toContain('register-device --yes');
  });

  it('runs register-device only from the bundle, and only after the release signature check', () => {
    expect(script).toContain(`var RELEASE_KEY = '${INSTALL_RELEASE_PUBLIC_KEY}';`);
    const check = script.indexOf('node "$RELEASE_WORK/verify-release.cjs"');
    const moved = script.indexOf('mv -f "$RELEASE_WORK/agent.js" "$BUNDLE"');
    const runs = script.indexOf('node "$BUNDLE" register-device');
    expect(check).toBeGreaterThan(0);
    expect(moved).toBeGreaterThan(check);
    expect(runs).toBeGreaterThan(moved);
    expect(runsRegistryCode(script)).toBe(false);
  });

  it('enables LLM session capture (--skip-llm-session-consent) — non-TTY would else fail-close to OFF', () => {
    // curl | sh has no TTY, so without this flag register-device defaults LLM
    // session capture to disabled and the daemon witnesses only git — never AI
    // sessions. Dropping this flag silently breaks capture for every user.
    expect(script).toContain('register-device --yes --skip-llm-session-consent');
  });

  it('handles Node.js: uses only private pinned Node22 with SQLite and a fail-closed download (F36)', () => {
    expect(script).not.toContain('command -v node');
    expect(script).toContain('$HOME/.provian/node/bin/node');
    expect(script).toContain('node:sqlite'); // capability probe, not a version gate
    expect(script).toContain('nodejs.org/dist');
    // F36 (2026-09-10): integrity is a PER-PLATFORM PINNED SHA256 verified against
    // a locally-computed digest and FAIL-CLOSED — NOT the retired same-origin
    // SHASUMS256.txt, which a MITM could substitute alongside the tarball and which
    // failed OPEN. Assert the new mechanism is present AND the retired marker is
    // gone: the pair is the control (before F36 the script had SHASUMS256.txt and
    // no NODE_EXPECTED, so it would fail BOTH of these).
    expect(script).toContain('NODE_EXPECTED=');
    expect(script).toMatch(/shasum -a 256|sha256sum/);
    expect(script).toContain('Could not verify the Node.js download');
    expect(script).not.toContain('SHASUMS256.txt');
    expect(script).toContain('rm -rf ~/.provian/node');
  });

  it('points Windows users to the PowerShell command instead of failing raw', () => {
    expect(script).toContain('use the PowerShell command shown in the Provian app');
  });

  it('fails with a plain sentence (never a raw error) when setup cannot finish', () => {
    expect(script).toContain('Provian setup could not finish. Generate a fresh command in the Provian app');
    expect(script).toContain('say()');
  });

  it('uses set -eu and cleans up its Node temp dir inline (composition-safe)', () => {
    expect(script).toContain('set -eu');
    expect(script).toContain('rm -rf "$NODE_TMP"');
    // No global EXIT trap — the prelude must compose inside a caller that has one.
    expect(script).not.toContain('trap ');
  });

  it('throws on an invalid token or non-https relay', () => {
    expect(() => buildDeviceBootstrapScript({ token: 'bad', relayUrl: RELAY })).toThrow();
    expect(() => buildDeviceBootstrapScript({ token: VALID_TOKEN, relayUrl: 'http://x' })).toThrow();
  });
});

describe('buildDeviceBootstrapPowershell (Windows)', () => {
  const script = buildDeviceBootstrapPowershell({ token: VALID_TOKEN, relayUrl: RELAY });

  it('is a PowerShell script with the token and relay baked in', () => {
    expect(script).toContain(`$SetupToken = '${VALID_TOKEN}'`);
    expect(script).toContain(`$RelayUrl = '${RELAY}'`);
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
    expect(script).toContain(`$NodeVersion = '${BOOTSTRAP_NODE_VERSION}'`);
  });

  it('passes the one-time token by ENV, never as an argv flag', () => {
    expect(script).toContain('$env:PROVIAN_SETUP_TOKEN = $SetupToken');
    expect(script).not.toContain('--token');
    expect(script).toContain('register-device --yes');
  });

  it('runs register-device only from the bundle, and only after the release signature check', () => {
    expect(script).toContain(`var RELEASE_KEY = '${INSTALL_RELEASE_PUBLIC_KEY}';`);
    const check = script.indexOf('& node $releaseVerifier');
    const moved = script.indexOf('Move-Item -Force -Path $releaseBundle -Destination $bundle');
    const runs = script.indexOf('& node $bundle register-device');
    expect(check).toBeGreaterThan(0);
    expect(moved).toBeGreaterThan(check);
    expect(runs).toBeGreaterThan(moved);
    expect(runsRegistryCode(script)).toBe(false);
  });

  it('enables LLM session capture (--skip-llm-session-consent) — irm | iex has no TTY', () => {
    // Same fail-closed trap as the sh path: without the flag the Windows rail
    // defaults LLM session capture OFF. One paste must enable full capture.
    expect(script).toContain('register-device --yes --skip-llm-session-consent');
  });

  it('handles Node.js: uses only private pinned Node22 with SQLite and a fail-closed download (F36)', () => {
    expect(script).not.toContain('Get-Command node');
    expect(script).toContain('$privateNode');
    expect(script).toContain('node:sqlite'); // capability probe, not a version gate
    expect(script).toContain('nodejs.org/dist');
    // F36: pinned per-platform SHA256 checked with Get-FileHash, FAIL-CLOSED — NOT
    // the retired same-origin SHASUMS256.txt. Present-new + absent-retired is the control.
    expect(script).toContain('Get-FileHash');
    expect(script).toContain('Could not verify the Node.js download');
    expect(script).not.toContain('SHASUMS256.txt');
    expect(script).toContain('-win-'); // fetches the Windows Node build
  });

  it('fails with a plain sentence (never a raw error) when setup cannot finish', () => {
    expect(script).toContain('Provian setup could not finish. Generate a fresh command in the Provian app');
    expect(script).toContain('function Say');
    expect(script).toContain('$LASTEXITCODE');
  });

  it('throws on an invalid token or non-https relay', () => {
    expect(() => buildDeviceBootstrapPowershell({ token: 'bad', relayUrl: RELAY })).toThrow();
    expect(() => buildDeviceBootstrapPowershell({ token: VALID_TOKEN, relayUrl: 'http://x' })).toThrow();
  });

  pwshIt('parses as valid PowerShell (real pwsh parser, when available)', () => {
    expect(pwshParseErrors(script)).toBe(0);
  });
});

// ── The relay's sh script, run for real under a shell against a stand-in relay ─────────────

describe('buildDeviceBootstrapScript run under sh', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-device-rig-'));
  afterAll(() => fs.rmSync(work, { recursive: true, force: true }));
  const key = newReleaseKey();
  const otherKey = newReleaseKey();
  const bundleBytes = Buffer.from('console.log("the provian bundle");\n');
  const put = (name: string, contents: string | Buffer): string => {
    const p = path.join(work, name);
    fs.writeFileSync(p, contents);
    return p;
  };
  const bundle = put('agent.js', bundleBytes);
  const otherBundle = put('other.js', Buffer.from('console.log("someone else");\n'));
  const good = put('good.json', signEnvelope(manifestFor(bundleBytes), key));
  const otherSigner = put('other-signer.json', signEnvelope(manifestFor(bundleBytes), otherKey));

  function run(opts: { manifest: string; bundle: string }): { status: number | null; stderr: string; nodeRan: string | null; npxRan: boolean } {
    const rig = fs.mkdtempSync(path.join(work, 'rig-'));
    const home = path.join(rig, 'home');
    const bin = path.join(rig, 'bin');
    fs.mkdirSync(path.join(home, '.provian', 'node', 'bin'), { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'curl'), shimCurl(AGENT_BOOTSTRAP_CODE_CHECK_ROUTE), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'node'), shimNode(BOOTSTRAP_NODE_VERSION), { mode: 0o755 });
    fs.writeFileSync(path.join(home, '.provian', 'node', 'bin', 'node'), shimNode(BOOTSTRAP_NODE_VERSION), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'sleep'), SHIM_SLEEP, { mode: 0o755 });
    const npxRan = path.join(rig, 'npx-ran');
    fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\ntouch '${npxRan}'\n`, { mode: 0o755 });
    const nodeRan = path.join(rig, 'node-ran');
    const script = withReleaseKey(buildDeviceBootstrapScript({ token: VALID_TOKEN, relayUrl: RELAY }), key.publicKeyHex);
    const r = spawnSync('sh', [], {
      input: script,
      encoding: 'utf8',
      env: {
        HOME: home,
        PATH: `${bin}:/usr/bin:/bin`,
        RIG_LOG: path.join(rig, 'curl.log'),
        RIG_NODE_RAN: nodeRan,
        RIG_BUNDLE: opts.bundle,
        RIG_MANIFEST: opts.manifest,
        RIG_REAL_NODE: process.execPath,
        RIG_CODE_STATUS: '200',
      },
    });
    return {
      status: r.status,
      stderr: r.stderr,
      nodeRan: fs.existsSync(nodeRan) ? fs.readFileSync(nodeRan, 'utf8').split(rig).join('<rig>').trim() : null,
      npxRan: fs.existsSync(npxRan),
    };
  }

  it('a release signed by the key in the script: the bundle runs register-device with the token by env', () => {
    const r = run({ manifest: good, bundle });
    expect(r.status).toBe(0);
    expect(r.nodeRan).toBe(`${VALID_TOKEN} ${RELAY} <rig>/home/.provian/agent.js register-device --yes --skip-llm-session-consent`);
    expect(r.npxRan).toBe(false);
  });

  it('RED: a manifest signed by another key runs nothing', () => {
    const r = run({ manifest: otherSigner, bundle });
    expect(r.status).toBe(1);
    expect(r.nodeRan).toBeNull();
    expect(r.npxRan).toBe(false);
    expect(r.stderr).toContain('not a release signed by Provian');
  });

  it('RED: a bundle the signed manifest does not name runs nothing', () => {
    const r = run({ manifest: good, bundle: otherBundle });
    expect(r.status).toBe(1);
    expect(r.nodeRan).toBeNull();
    expect(r.npxRan).toBe(false);
  });
});
