/**
 * The installers on each platform: the Windows window stays open and nothing exits the host, a
 * download never trips over a short TEMP path, the provian command lands on the user's PATH with
 * no administrator rights, a musl Linux gets the musl build of Node.js (and is told exactly what to
 * install when it lacks curl or the C++ runtime), and no install line silently replaces the device a
 * computer already is.
 *
 * Each guard has its RED control: the violating input is fed to the same check and the check
 * reports it.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildStaticInstallPs, buildStaticInstallSh, curlRequiredSh, deviceReplacementCheckSh } from './static-installer';
import { buildDeviceBootstrapPowershell } from './device-bootstrap-script';
import { buildAgentBootstrapPowershell, buildAgentDeviceBootstrapPowershell } from './agent-bootstrap-script';
import { BOOTSTRAP_NODE_MUSL_BASE, BOOTSTRAP_NODE_VERSION, nodeEnsurePs, nodeEnsureSh } from './bootstrap-node-ensure';
import { PS_STOP, provianCommandOnPathPs, psHostExits, psInstallFrame } from './powershell-install-frame';

const RELAY = 'https://api.provian.ai';
const HEX = 'a'.repeat(64);

const windowsScripts: Array<[string, string]> = [
  ['install.ps1', buildStaticInstallPs()],
  ['relay device script', buildDeviceBootstrapPowershell({ token: HEX, relayUrl: RELAY })],
  ['relay agent script', buildAgentBootstrapPowershell({ token: 'PROV-ABCD-EFGH', relayUrl: RELAY })],
  ['relay agent-device script', buildAgentDeviceBootstrapPowershell({ token: HEX, relayUrl: RELAY, deviceName: 'box' })],
];

describe('Windows: an install never closes the person\'s window', () => {
  it('RED control: an exit statement is found, and one inside the verifier here-string is not', () => {
    expect(psHostExits("if ($x) {\n  Say 'no'\n  exit 1\n}")).toEqual(['exit 1']);
    expect(psHostExits('exit $LASTEXITCODE')).toEqual(['exit $LASTEXITCODE']);
    expect(psHostExits("$js = @'\nprocess.exit(3);\nexit 1\n'@\nSay 'ok'")).toEqual([]);
    expect(psHostExits("Say 'the process exits cleanly' # exit 1 in a comment")).toEqual([]);
  });

  it.each(windowsScripts)('%s has no exit statement anywhere', (_name, script) => {
    expect(psHostExits(script)).toEqual([]);
  });

  it.each(windowsScripts)('%s runs inside one script block that stops by returning', (_name, script) => {
    const body = script.slice(script.indexOf('\n& {\n'));
    expect(body.startsWith('\n& {\n$ErrorActionPreference = \'Stop\'\n$ProgressPreference = \'SilentlyContinue\'\n')).toBe(true);
    expect(script.trimEnd().endsWith('}')).toBe(true);
    // Every stop in the body is the frame's own (exit code 1, then return).
    expect(script.split(PS_STOP).length - 1).toBeGreaterThan(0);
  });

  it('RED control: the frame refuses a body that would exit the host', () => {
    expect(() => psInstallFrame('# header', "Say 'x'\nexit 1\n")).toThrow(/must not exit the host/);
  });
});

describe('Windows: a short (8.3) TEMP path cannot stop the install', () => {
  /** The pattern that broke: a folder under TEMP removed with -ErrorAction SilentlyContinue. */
  const tempRemovalTrap = (ps: string): boolean =>
    /\$env:TEMP/.test(ps.replace(/^#.*$/gm, '').replace(/\[Environment\]::[A-Za-z]+\(\$tempVar[^\n]*/g, ''))
    || /Remove-Item[^\n]*-ErrorAction SilentlyContinue/.test(ps);

  it('RED control: the earlier prelude is the trap', () => {
    const earlier = "$nodeTmp = Join-Path $env:TEMP ('provian-' + [guid]::NewGuid())\n"
      + 'Remove-Item -Recurse -Force -Path $nodeTmp -ErrorAction SilentlyContinue';
    expect(tempRemovalTrap(earlier)).toBe(true);
  });

  it('the Node prelude unpacks under ~\\.provian and removes its folder with the never-throwing helper', () => {
    const ps = nodeEnsurePs();
    expect(tempRemovalTrap(ps)).toBe(false);
    expect(ps).toContain("$nodeTmp = Join-Path $nodeHome ('.node-download.'");
    expect(ps).toContain('Remove-ProvianPath $nodeTmp');
  });

  it.each(windowsScripts)('%s never removes with -ErrorAction SilentlyContinue and resolves TEMP to its long form', (_name, script) => {
    expect(tempRemovalTrap(script)).toBe(false);
    expect(script).toContain("(Get-Item -LiteralPath $tempPath -ErrorAction Stop).FullName");
  });
});

describe('Windows: the provian command is on the user\'s PATH, with no administrator rights', () => {
  /** A PATH write that needs elevation, or one that flattens %VARIABLES% / truncates (setx). */
  const unsafePathWrite = (ps: string): string | null => {
    if (/'Machine'|HKLM:/.test(ps)) return 'machine scope';
    if (/\bsetx\b/i.test(ps)) return 'setx';
    if (/SetEnvironmentVariable\('Path'/.test(ps)) return 'expands the user PATH';
    if (!/DoNotExpandEnvironmentNames/.test(ps)) return 'reads the PATH expanded';
    return null;
  };

  it('RED control: machine scope, setx and an expanding rewrite are each reported', () => {
    expect(unsafePathWrite("[Environment]::SetEnvironmentVariable('Path', $p, 'Machine')")).toBe('machine scope');
    expect(unsafePathWrite('setx PATH "%PATH%;C:\\x" DoNotExpandEnvironmentNames')).toBe('setx');
    expect(unsafePathWrite("[Environment]::SetEnvironmentVariable('Path', $p, 'User') DoNotExpandEnvironmentNames")).toBe('expands the user PATH');
  });

  it('writes HKCU\\Environment only, keeps the value type, and updates this window', () => {
    const ps = provianCommandOnPathPs();
    expect(unsafePathWrite(ps)).toBeNull();
    expect(ps).toContain("New-ItemProperty -Path 'HKCU:\\Environment' -Name 'Path' -PropertyType $pathKind");
    expect(ps).toContain('$env:Path = "$env:Path;$provianBin"');
  });

  it.each(windowsScripts)('%s puts the command on PATH after the release check', (_name, script) => {
    const check = script.indexOf('& node $releaseVerifier');
    const onPath = script.indexOf("$provianBin = Join-Path $provianHome 'bin'");
    expect(check).toBeGreaterThan(0);
    expect(onPath).toBeGreaterThan(check);
  });
});

describe('TLS-inspecting proxies on macOS and Windows: Node reads the OS trust store', () => {
  it('the sh prelude sets NODE_USE_SYSTEM_CA on macOS, and the PowerShell prelude on Windows', () => {
    expect(nodeEnsureSh()).toMatch(/"Darwin" \]; then\n {2}NODE_USE_SYSTEM_CA=1\n {2}export NODE_USE_SYSTEM_CA/);
    expect(nodeEnsurePs()).toContain("if (-not $env:NODE_USE_SYSTEM_CA) { $env:NODE_USE_SYSTEM_CA = '1' }");
  });
});

// ---------------------------------------------------------------------------------------------
// Executed sh: the musl refusal and the device-replacement check, against stub commands.
// ---------------------------------------------------------------------------------------------

let work: string;
beforeAll(() => { work = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-installer-platform-')); });
afterAll(() => { fs.rmSync(work, { recursive: true, force: true }); });

function stub(dir: string, name: string, body: string): void {
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

describe('Linux with musl (Alpine): the install fetches the musl build of Node.js', () => {
  type Libc = 'musl' | 'glibc' | 'unknown';
  function runPrelude(libc: Libc, opts: { apk?: boolean; arch?: string } = {}):
  { status: number | null; stderr: string; curlArgs: string | null } {
    const dir = fs.mkdtempSync(path.join(work, `${libc}-`));
    const bin = path.join(dir, 'bin');
    const home = path.join(dir, 'home');
    fs.mkdirSync(bin);
    fs.mkdirSync(home);
    const marker = path.join(dir, 'curl-args');
    stub(bin, 'uname', `case "$1" in -s) echo Linux ;; -m) echo ${opts.arch ?? 'x86_64'} ;; *) echo Linux ;; esac`);
    stub(bin, 'getconf', libc === 'glibc' ? 'echo "glibc 2.36"' : 'exit 1');
    stub(bin, 'ldd', libc === 'glibc' ? 'echo "ldd (GNU libc) 2.36"'
      : libc === 'musl' ? 'echo "musl libc (x86_64)" >&2; exit 1' : 'exit 1');
    if (opts.apk) stub(bin, 'apk', 'exit 0');
    // The download stub records what it was asked for, then fails, so nothing is unpacked.
    stub(bin, 'curl', `printf '%s\\n' "$*" > '${marker}'; exit 22`);
    const script = `set -eu\nsay() { printf '%s\\n' "$*" >&2; }\n${nodeEnsureSh()}\n`;
    const r = spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
    });
    return { status: r.status, stderr: r.stderr, curlArgs: fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null };
  }
  const v = BOOTSTRAP_NODE_VERSION;
  // The host running this suite: whether a libstdc++ sits where the Alpine check looks.
  const hostHasLibstdcxx = ['/usr/lib', '/lib', '/usr/local/lib'].some((d) => fs.existsSync(path.join(d, 'libstdc++.so.6')));

  it.each([['x86_64', 'x64'], ['aarch64', 'arm64']])('a musl system (%s) downloads the musl build from unofficial-builds', (uname, arch) => {
    const r = runPrelude('musl', { arch: uname });
    expect(r.curlArgs).toContain(`${BOOTSTRAP_NODE_MUSL_BASE}/${v}/node-${v}-linux-${arch}-musl.tar.gz`);
    expect(r.curlArgs).not.toContain('https://nodejs.org/');
    expect(r.stderr).toContain('Could not download Node.js');
  });

  it('RED control: a glibc system downloads the official build, never the musl one', () => {
    const r = runPrelude('glibc');
    expect(r.curlArgs).toContain(`https://nodejs.org/dist/${v}/node-${v}-linux-x64.tar.gz`);
    expect(r.curlArgs).not.toContain('musl');
    expect(r.curlArgs).not.toContain('unofficial-builds');
  });

  it('Alpine without the C++ runtime is told the exact package before anything downloads', () => {
    const r = runPrelude('musl', { apk: true });
    if (hostHasLibstdcxx) {
      // This host has the library where Alpine keeps it, so the check passes and the download runs.
      expect(r.curlArgs).toContain('-musl.tar.gz');
    } else {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('apk add --no-cache libstdc++');
      expect(r.curlArgs).toBeNull();
    }
  });

  it('a Linux whose C library cannot be told stops before downloading (RED: glibc and musl both go on)', () => {
    const r = runPrelude('unknown');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not tell which C library this Linux uses');
    expect(r.curlArgs).toBeNull();
    expect(runPrelude('glibc').curlArgs).not.toBeNull();
    expect(runPrelude('musl').curlArgs).not.toBeNull();
  });

  it('install.sh carries the musl pins in the same fail-closed check as the official ones', () => {
    const sh = buildStaticInstallSh();
    expect(sh).toContain('case "$NODE_OS-$NODE_ARCH$NODE_LIBC_SUFFIX" in');
    expect(sh).toMatch(/\n {4}linux-x64-musl\) NODE_EXPECTED='[0-9a-f]{64}' ;;/);
    expect(sh).toMatch(/\n {4}linux-arm64-musl\) NODE_EXPECTED='[0-9a-f]{64}' ;;/);
    expect(sh).not.toContain('does not use the GNU C library');
  });
});

describe('a system without curl is told exactly what to install (sh)', () => {
  function runCheck(withCurl: boolean, withApk: boolean): { status: number | null; stderr: string } {
    const bin = fs.mkdtempSync(path.join(work, 'nocurl-'));
    if (withCurl) stub(bin, 'curl', 'exit 0');
    if (withApk) stub(bin, 'apk', 'exit 0');
    const script = `set -eu\nsay() { printf '%s\\n' "$*" >&2; }\n${curlRequiredSh()}\necho passed >&2\n`;
    const r = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', env: { PATH: bin } });
    return { status: r.status, stderr: r.stderr };
  }

  it('Alpine (apk, no curl): one line installs curl and the C++ runtime', () => {
    const r = runCheck(false, true);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('  apk add --no-cache curl libstdc++');
    expect(r.stderr).not.toContain('passed');
  });

  it('another system without curl is told to install curl', () => {
    const r = runCheck(false, false);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Install curl');
    expect(r.stderr).not.toContain('apk add');
  });

  it('RED control: with curl present the install goes on', () => {
    expect(runCheck(true, true)).toEqual({ status: 0, stderr: 'passed\n' });
  });

  it('install.sh checks for curl before its first download', () => {
    const sh = buildStaticInstallSh();
    const check = sh.indexOf('if ! command -v curl >/dev/null 2>&1; then');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(sh.indexOf('$(curl '));
    expect(check).toBeLessThan(sh.indexOf('if ! curl '));
  });
});

describe('no install line silently replaces the device this computer already is (sh)', () => {
  function runCheck(mode: string, creds: string | null, replace = false, check = deviceReplacementCheckSh()):
  { status: number | null; stderr: string } {
    const home = fs.mkdtempSync(path.join(work, 'home-'));
    if (creds !== null) {
      fs.mkdirSync(path.join(home, '.provian'));
      fs.writeFileSync(path.join(home, '.provian', 'credentials'), creds);
    }
    const script = `set -eu\nsay() { printf '%s\\n' "$*" >&2; }\nMODE=${mode}\n${check}\necho passed >&2\n`;
    const r = spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: home, ...(replace ? { PROVIAN_REPLACE_DEVICE: '1' } : {}) },
    });
    return { status: r.status, stderr: r.stderr };
  }
  const HUMAN = 'PROVIAN_DEVICE_KEY=dk_1\nPROVIAN_DEVICE_SECRET=s\nPROVIAN_RELAY_URL=https://api.provian.ai\n';
  const HUMAN_EXPLICIT = `${HUMAN}PROVIAN_OWNER_TYPE=human\n`;
  const AGENT = `${HUMAN}PROVIAN_OWNER_TYPE=agent\nPROVIAN_AGENT_WALLET_ID=wallet_aw_1\n`;
  const AGENT_QUOTED = `export PROVIAN_DEVICE_KEY="dk_1"\nexport PROVIAN_OWNER_TYPE="agent"\n`;

  it.each([
    ['agent', HUMAN], ['agent', HUMAN_EXPLICIT], ['agent-device', HUMAN], ['device', AGENT], ['device', AGENT_QUOTED],
  ])('%s line over another owner\'s device stops, says why, and names the deliberate way', (mode, creds) => {
    const r = runCheck(mode, creds);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('nothing was changed');
    expect(r.stderr).toContain('PROVIAN_REPLACE_DEVICE=1');
    expect(r.stderr).not.toContain('passed');
  });

  it.each([
    ['agent', AGENT], ['agent-device', AGENT], ['device', HUMAN], ['device', HUMAN_EXPLICIT], ['agent', null], ['device', null],
    ['restore', HUMAN], ['agent', 'PROVIAN_RELAY_URL=https://api.provian.ai\n'],
  ])('%s line over the same owner (or no device) goes on', (mode, creds) => {
    const r = runCheck(mode, creds);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('passed');
  });

  it('PROVIAN_REPLACE_DEVICE=1 on the line replaces it on purpose', () => {
    expect(runCheck('agent', HUMAN, true).status).toBe(0);
    expect(runCheck('device', AGENT, true).status).toBe(0);
  });

  it('RED control: without the check, an agent line over a person\'s device goes straight on', () => {
    const r = runCheck('agent', HUMAN, false, ':');
    expect(r.status).toBe(0);
  });

  it('install.sh runs the check before anything is downloaded', () => {
    const sh = buildStaticInstallSh();
    expect(sh.indexOf('PROVIAN_CREDS=')).toBeGreaterThan(0);
    expect(sh.indexOf('PROVIAN_CREDS=')).toBeLessThan(sh.indexOf('NODE_VERSION='));
    const ps = buildStaticInstallPs();
    expect(ps.indexOf('$provianCreds =')).toBeGreaterThan(0);
    expect(ps.indexOf('$provianCreds =')).toBeLessThan(ps.indexOf('$NodeVersion ='));
  });
});
