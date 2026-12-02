/**
 * The package's postinstall clears the macOS helper's quarantine flag with the system xattr, named
 * by its absolute path, never through PATH: a PATH lookup would run whatever `xattr` the
 * installing shell's PATH puts first.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

interface SpawnCall { command: string; args: readonly string[] }
interface PostinstallHelper {
  XATTR: string;
  installDarwinHelper(options: {
    source: string;
    home: string;
    spawn: (command: string, args: readonly string[], opts: object) => unknown;
  }): void;
}

const helper = createRequire(__filename)(path.resolve(__dirname, '..', 'scripts', 'postinstall-helper.js')) as PostinstallHelper;

/** True only when every process the postinstall started was named by an absolute path. */
const allAbsolute = (calls: readonly SpawnCall[]): boolean => calls.every((c) => path.isAbsolute(c.command));

describe('postinstall-helper quarantine clear', () => {
  let work: string;
  beforeEach(() => { work = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-postinstall-')); });
  afterEach(() => { fs.rmSync(work, { recursive: true, force: true }); });

  function install(): SpawnCall[] {
    const source = path.join(work, 'ProvianForegroundHelper.app');
    fs.mkdirSync(path.join(source, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(source, 'Contents', 'MacOS', 'ProvianForegroundHelper'), 'helper');
    const home = path.join(work, 'home');
    fs.mkdirSync(home);
    const calls: SpawnCall[] = [];
    helper.installDarwinHelper({ source, home, spawn: (command, args) => { calls.push({ command, args }); return { status: 0 }; } });
    return calls;
  }

  it('runs /usr/bin/xattr on the copied helper, and nothing named through PATH', () => {
    const calls = install();
    const target = path.join(work, 'home', '.provian', 'helpers', 'darwin', 'ProvianForegroundHelper.app');
    expect(fs.existsSync(path.join(target, 'Contents', 'MacOS', 'ProvianForegroundHelper'))).toBe(true);
    expect(calls).toEqual([{ command: '/usr/bin/xattr', args: ['-dr', 'com.apple.quarantine', target] }]);
    expect(helper.XATTR).toBe('/usr/bin/xattr');
    expect(calls.length).toBeGreaterThan(0);
    expect(allAbsolute(calls)).toBe(true);
  });

  it('RED control: a bare command name is a PATH lookup the check refuses', () => {
    expect(allAbsolute([{ command: 'xattr', args: ['-dr', 'com.apple.quarantine', '/x'] }])).toBe(false);
  });
});
