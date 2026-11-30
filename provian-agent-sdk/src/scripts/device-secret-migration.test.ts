/**
 * The device secret leaves the shell startup files and lives only in the 0600 credentials file.
 * An install from an earlier release exported it from ~/.zshrc / ~/.bashrc; the daemon's next
 * start (and any register-device run) moves it, secures it in the credentials file FIRST, and
 * leaves every other byte of each startup file, and its mode, as it was.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CREDS_START_MARKER,
  CREDS_END_MARKER,
  migrateDeviceSecretOutOfProfiles,
} from './device-secret-migration';
import { readCredentialsFile, writeCredentialsFile } from './credentials';
import { API_SECRET_ARGV_REFUSAL, parseArgs } from './register-device';

const KEY = `pdk_${'a'.repeat(32)}`;
const SECRET = `pds_${'b'.repeat(64)}`;
const OTHER_SECRET = `pds_${'e'.repeat(64)}`;
const DEVICE_ID = `dev_${'c'.repeat(64)}`;

/** The block an earlier register-device wrote. */
function legacyBlock(secret = SECRET): string {
  return [
    CREDS_START_MARKER,
    '# Device: atlas-mac',
    `export PROVIAN_DEVICE_KEY=${KEY}`,
    `export PROVIAN_DEVICE_SECRET=${secret}`,
    `export PROVIAN_DEVICE_ID=${DEVICE_ID}`,
    'export PROVIAN_RELAY_URL=https://api.provian.ai',
    CREDS_END_MARKER,
  ].join('\n');
}

const BEFORE = '# my shell config\nalias ll="ls -la"\nexport PATH="$HOME/bin:$PATH"\n\n';
const AFTER = '\n\n# trailing user content\nsource ~/.secrets-of-my-own\n';

let home: string;
let credentialsPath: string;
let logs: string[];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-secret-migration-'));
  fs.mkdirSync(path.join(home, '.provian'), { mode: 0o700 });
  credentialsPath = path.join(home, '.provian', 'credentials');
  logs = [];
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const run = () => migrateDeviceSecretOutOfProfiles({ home, credentialsPath, log: (l) => logs.push(l) });
const write = (rel: string, content: string, mode = 0o644): string => {
  const file = path.join(home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
  return file;
};
const modeOf = (file: string): number => fs.statSync(file).mode & 0o777;

/** Every log line is checked: a secret must never be printed. */
function expectNoSecretIn(lines: string[]): void {
  for (const line of lines) expect(line).not.toMatch(/pds_[a-f0-9]{8}/);
}

describe('a startup file holding the device secret', () => {
  it('moves it: the credentials file gets it first (0600), the block goes, every other byte stays, mode kept', () => {
    const zshrc = write('.zshrc', `${BEFORE}${legacyBlock()}${AFTER}`, 0o640);
    const result = run();

    expect(result.files).toEqual([{ file: '~/.zshrc', status: 'moved' }]);
    expect(result.credentialsWritten).toBe(true);
    const creds = readCredentialsFile(credentialsPath);
    expect(creds?.deviceKey).toBe(KEY);
    expect(creds?.deviceSecret).toBe(SECRET);
    expect(creds?.deviceId).toBe(DEVICE_ID);
    expect(modeOf(credentialsPath)).toBe(0o600);

    // The block's lines are gone and nothing else moved: the bytes around it are identical.
    expect(fs.readFileSync(zshrc, 'utf8')).toBe(`${BEFORE}${AFTER.replace(/^\n/, '')}`);
    expect(fs.readFileSync(zshrc, 'utf8')).not.toContain('PROVIAN_DEVICE_SECRET');
    expect(modeOf(zshrc)).toBe(0o640);
    expectNoSecretIn(logs);
  });

  it('a credentials file that already holds a secret is the authority: left byte-identical, startup copy removed', () => {
    writeCredentialsFile({ deviceKey: KEY, deviceSecret: OTHER_SECRET, relayUrl: 'https://api.provian.ai', ownerType: 'agent', agentWalletId: 'wallet_aw_x' }, credentialsPath);
    const before = fs.readFileSync(credentialsPath);
    const bashrc = write('.bashrc', `${BEFORE}${legacyBlock()}${AFTER}`);
    const result = run();

    expect(result.files).toEqual([{ file: '~/.bashrc', status: 'moved' }]);
    expect(result.credentialsWritten).toBe(false);
    expect(fs.readFileSync(credentialsPath).equals(before)).toBe(true);
    expect(fs.readFileSync(bashrc, 'utf8')).not.toContain('pds_');
  });

  it('a hand-written export outside any block (the old docs form, quoted) moves too', () => {
    const profile = write('.profile', `${BEFORE}export PROVIAN_DEVICE_KEY="${KEY}"\nexport PROVIAN_DEVICE_SECRET="${SECRET}"\necho hi\n`);
    const result = run();

    expect(result.files).toEqual([{ file: '~/.profile', status: 'moved' }]);
    expect(readCredentialsFile(credentialsPath)?.deviceSecret).toBe(SECRET);
    // Only the secret line goes; the key line is not a secret and is the user's to keep.
    expect(fs.readFileSync(profile, 'utf8')).toBe(`${BEFORE}export PROVIAN_DEVICE_KEY="${KEY}"\necho hi\n`);
  });

  it('fish `set -gx` lines move', () => {
    const fish = write(path.join('.config', 'fish', 'config.fish'), [
      'set -gx EDITOR vim', CREDS_START_MARKER, `set -gx PROVIAN_DEVICE_KEY ${KEY}`, `set -gx PROVIAN_DEVICE_SECRET ${SECRET}`, CREDS_END_MARKER, 'fish_greeting', '',
    ].join('\n'));
    run();
    expect(readCredentialsFile(credentialsPath)?.deviceSecret).toBe(SECRET);
    expect(fs.readFileSync(fish, 'utf8')).toBe('set -gx EDITOR vim\nfish_greeting\n');
  });

  it('CRLF line endings and a missing final newline survive byte for byte', () => {
    const zshrc = write('.zshrc', `a\r\nb\r\nexport PROVIAN_DEVICE_KEY=${KEY}\r\nexport PROVIAN_DEVICE_SECRET=${SECRET}\r\nlast`);
    run();
    expect(fs.readFileSync(zshrc, 'utf8')).toBe(`a\r\nb\r\nexport PROVIAN_DEVICE_KEY=${KEY}\r\nlast`);
    expect(readCredentialsFile(credentialsPath)?.deviceSecret).toBe(SECRET);
  });

  it('non-UTF-8 bytes elsewhere in the file are kept exactly', () => {
    const file = path.join(home, '.zshrc');
    const head = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x80, 0x0a]);
    fs.writeFileSync(file, Buffer.concat([head, Buffer.from(`${legacyBlock()}\n`)]));
    run();
    expect(fs.readFileSync(file).equals(head)).toBe(true);
  });

  it('a symlinked dotfile stays a symlink; its target is the file rewritten', () => {
    const target = write(path.join('dotfiles', 'zshrc'), `${BEFORE}${legacyBlock()}${AFTER}`, 0o600);
    fs.symlinkSync(target, path.join(home, '.zshrc'));
    run();
    expect(fs.lstatSync(path.join(home, '.zshrc')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).not.toContain('PROVIAN_DEVICE_SECRET');
    expect(modeOf(target)).toBe(0o600);
  });

  it('every startup file is handled in one pass', () => {
    write('.zshrc', legacyBlock());
    write('.bashrc', legacyBlock());
    write('.bash_profile', `export PROVIAN_DEVICE_SECRET=${SECRET}\n`);
    const result = run();
    expect(result.files.map((f) => f.status)).toEqual(['moved', 'moved', 'moved']);
  });

  it('is idempotent: a second run changes nothing and reports nothing', () => {
    const zshrc = write('.zshrc', `${BEFORE}${legacyBlock()}${AFTER}`);
    run();
    const afterFirst = fs.readFileSync(zshrc);
    const credsAfterFirst = fs.readFileSync(credentialsPath);
    const second = run();
    expect(second.files).toEqual([]);
    expect(second.credentialsWritten).toBe(false);
    expect(fs.readFileSync(zshrc).equals(afterFirst)).toBe(true);
    expect(fs.readFileSync(credentialsPath).equals(credsAfterFirst)).toBe(true);
  });

  it('a line that only refers to the variable (an old OTel header) holds no secret and stays', () => {
    const header = 'export OTEL_EXPORTER_OTLP_HEADERS="Authorization=DeviceKey $PROVIAN_DEVICE_KEY:$PROVIAN_DEVICE_SECRET"\n';
    const zshrc = write('.zshrc', `${header}${legacyBlock()}\n`);
    run();
    expect(fs.readFileSync(zshrc, 'utf8')).toBe(header);
  });

  it('a file with no secret is never touched', () => {
    const zshrc = write('.zshrc', BEFORE);
    const mtime = fs.statSync(zshrc).mtimeMs;
    expect(run().files).toEqual([]);
    expect(fs.statSync(zshrc).mtimeMs).toBe(mtime);
    expect(fs.existsSync(credentialsPath)).toBe(false);
  });
});

describe('when the secret cannot be secured first, the startup file is left exactly as it was', () => {
  it('no device key anywhere: nothing can hold the secret, so it stays (the device keeps working)', () => {
    const content = `${BEFORE}export PROVIAN_DEVICE_SECRET=${SECRET}\n`;
    const zshrc = write('.zshrc', content);
    const result = run();
    expect(result.files).toEqual([{ file: '~/.zshrc', status: 'kept', reason: 'no device key to keep beside it' }]);
    expect(fs.readFileSync(zshrc, 'utf8')).toBe(content);
    expect(fs.existsSync(credentialsPath)).toBe(false);
    expectNoSecretIn(logs);
  });

  it('a credentials file that is not private (0644) is not overwritten, and the startup copy stays', () => {
    fs.writeFileSync(credentialsPath, `PROVIAN_DEVICE_KEY=${KEY}\nPROVIAN_DEVICE_SECRET=${OTHER_SECRET}\n`);
    fs.chmodSync(credentialsPath, 0o644);
    const before = fs.readFileSync(credentialsPath);
    const content = legacyBlock();
    const zshrc = write('.zshrc', content);
    const result = run();
    expect(result.files[0].status).toBe('kept');
    expect(fs.readFileSync(credentialsPath).equals(before)).toBe(true);
    expect(fs.readFileSync(zshrc, 'utf8')).toBe(content);
  });

  it('a secret set in a form this does not rewrite is left alone, with a pointer to remove it', () => {
    const content = `export A=1 PROVIAN_DEVICE_SECRET=${SECRET}\n${legacyBlock()}\n`;
    const zshrc = write('.zshrc', content);
    const result = run();
    expect(result.files[0].status).toBe('kept');
    expect(fs.readFileSync(zshrc, 'utf8')).toBe(content);
    expect(logs.join('\n')).toContain('Remove that line by hand');
    expectNoSecretIn(logs);
  });

  it('two different secrets in one file: no guess, nothing moves', () => {
    const content = `${legacyBlock()}\nexport PROVIAN_DEVICE_SECRET=${OTHER_SECRET}\n`;
    const zshrc = write('.zshrc', content);
    expect(run().files[0].status).toBe('kept');
    expect(fs.readFileSync(zshrc, 'utf8')).toBe(content);
  });

  it('RED control: the log check fails on a line that carries a secret', () => {
    expect(() => expectNoSecretIn([`moved ${SECRET}`])).toThrow();
  });
});

describe('register-device never takes the API secret on the command line', () => {
  it('--api-secret (either spelling) is flagged for refusal and its value is not kept', () => {
    for (const argv of [['--api-secret', 'pvns_x'], ['--api-secret=pvns_x']]) {
      const args = parseArgs(['--agent', '--api-key', 'pvn_live_k', ...argv]);
      expect(args.apiSecretOnArgv).toBe(true);
      expect(Object.values(args)).not.toContain('pvns_x');
    }
    expect(API_SECRET_ARGV_REFUSAL).toContain('PROVIAN_API_SECRET');
  });

  it('RED control: an argv without it is not flagged', () => {
    expect(parseArgs(['--agent', '--api-key', 'pvn_live_k']).apiSecretOnArgv).toBeUndefined();
  });

  it('the device secret is never written to a startup file by register-device or the bundle', () => {
    for (const rel of ['register-device.ts', 'shell-profile.ts', '../bootstrap-flow.ts']) {
      const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      expect(src).not.toMatch(/buildExportLine\(\s*'PROVIAN_DEVICE_SECRET'/);
      expect(src).not.toContain('export PROVIAN_DEVICE_SECRET=${');
    }
  });
});
