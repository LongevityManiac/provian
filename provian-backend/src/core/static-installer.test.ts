/**
 * The installer the website serves is exactly what this repository builds: the committed
 * provian-website/public/install.sh and install.ps1 equal the builder's output, carry the pinned
 * release key, and nginx serves them as text.
 */
import { describe, it, expect } from '@jest/globals';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { STATIC_INSTALLER_OUTPUTS, buildStaticInstallPs, buildStaticInstallSh } from './static-installer';
import { INSTALL_PS1_PATH, INSTALL_RELEASE_PUBLIC_KEY, INSTALL_SH_PATH } from './signed-release-install';
import { BOOTSTRAP_NODE_SHA256 } from './bootstrap-node-ensure';

const REPO = path.resolve(__dirname, '../../..');
const committed = (repoPath: string): string => fs.readFileSync(path.join(REPO, repoPath), 'utf8');

describe('the committed static installer', () => {
  it('has two outputs, one per OS, at the paths the website serves', () => {
    expect(STATIC_INSTALLER_OUTPUTS.map((o) => o.repoPath)).toEqual([
      `provian-website/public${INSTALL_SH_PATH}`,
      `provian-website/public${INSTALL_PS1_PATH}`,
    ]);
  });

  it.each(STATIC_INSTALLER_OUTPUTS.map((o) => [o.repoPath, o.build] as const))(
    '%s is byte-identical to the builder (rebuild: npx tsx scripts/build-static-installer.ts)',
    (repoPath, build) => {
      expect(committed(repoPath)).toBe(build());
    },
  );

  it('RED control: one edited byte is a difference', () => {
    const sh = committed(STATIC_INSTALLER_OUTPUTS[0].repoPath);
    expect(sh.replace(INSTALL_RELEASE_PUBLIC_KEY, 'f'.repeat(64))).not.toBe(buildStaticInstallSh());
  });

  it('both carry the pinned release key and the pinned Node checksums themselves', () => {
    for (const text of [buildStaticInstallSh(), buildStaticInstallPs()]) {
      expect(text).toContain(`var RELEASE_KEY = '${INSTALL_RELEASE_PUBLIC_KEY}';`);
    }
    for (const [platform, sha] of Object.entries(BOOTSTRAP_NODE_SHA256)) {
      expect(platform.startsWith('win') ? buildStaticInstallPs() : buildStaticInstallSh()).toContain(sha);
    }
  });

  it('install.sh parses under sh', () => {
    const r = spawnSync('sh', ['-n'], { input: buildStaticInstallSh(), encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('nothing in either takes a token from the URL or argv: every mode variable is read from the environment', () => {
    const sh = buildStaticInstallSh();
    const ps = buildStaticInstallPs();
    for (const name of ['PROVIAN_CONNECTION_TOKEN', 'PROVIAN_AGENT_DEVICE_TOKEN', 'PROVIAN_SETUP_TOKEN', 'PROVIAN_RESTORE_WALLET_ID', 'PROVIAN_RECORDER_APP', 'PROVIAN_RECORDER_CODE']) {
      expect(sh).toContain(`"\${${name}:-}"`);
      expect(ps).toContain(`$env:${name}`);
    }
    expect(sh).not.toContain('--token');
    expect(ps).not.toContain('--token');
  });

  it('PowerShell: the bundle runs only after the release check, in every mode', () => {
    const ps = buildStaticInstallPs();
    const check = ps.indexOf('& node $releaseVerifier');
    expect(check).toBeGreaterThan(0);
    const runs = [...ps.matchAll(/& node \$bundle/g)].map((m) => m.index ?? -1);
    // agent, agent-device, restore, recorder, and this computer (register-device).
    expect(runs.length).toBe(5);
    for (const at of runs) expect(at).toBeGreaterThan(check);
  });

  it('sh: this computer runs the bundle only after the release check, and no mode exits before it', () => {
    const sh = buildStaticInstallSh();
    const check = sh.indexOf('node "$RELEASE_WORK/verify-release.cjs"');
    expect(check).toBeGreaterThan(0);
    const device = sh.indexOf('node "$BUNDLE" register-device');
    expect(device).toBeGreaterThan(check);
    expect(sh.indexOf('if [ "$MODE" = device ]; then')).toBeGreaterThan(check);
  });

  // Every mode runs only code that passed the signed release check: nothing is fetched from a
  // package registry and run at install time.
  const runsRegistryCode = (text: string): boolean => /\bnpx\b|\bnpm (exec|install|i)\b|@latest\b/.test(text);

  it('no mode of either installer runs a package from a registry', () => {
    expect(runsRegistryCode(buildStaticInstallSh())).toBe(false);
    expect(runsRegistryCode(buildStaticInstallPs())).toBe(false);
  });

  it('RED control: the registry check finds an npx line', () => {
    expect(runsRegistryCode(`${buildStaticInstallSh()}\nnpx -y @provian/agent-sdk@1.33.0 register-device\n`)).toBe(true);
    expect(runsRegistryCode("& npx -y '@provian/agent-sdk@1.33.0' register-device")).toBe(true);
  });

  it('nginx serves both as UTF-8 text from exact locations', () => {
    const conf = fs.readFileSync(path.join(REPO, 'provian-website/nginx.conf'), 'utf8');
    for (const p of [INSTALL_SH_PATH, INSTALL_PS1_PATH]) {
      const block = conf.slice(conf.indexOf(`location = ${p} {`));
      expect(block.startsWith(`location = ${p} {`)).toBe(true);
      const body = block.slice(0, block.indexOf('\n    }'));
      expect(body).toContain('default_type text/plain;');
      expect(body).toContain('charset utf-8;');
    }
  });
});
