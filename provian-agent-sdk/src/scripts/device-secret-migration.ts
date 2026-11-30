/**
 * device-secret-migration — move a device secret out of the user's shell startup files.
 *
 * The device secret lives in ONE place: the 0600 credentials file (~/.provian/credentials). Older
 * releases also wrote it into ~/.zshrc / ~/.bashrc as `export PROVIAN_DEVICE_SECRET=…` inside a
 * marker block, where it sat in a world-readable (usually 0644) file that dotfile syncs, backups
 * and screen shares carry. This removes it from there on the daemon's next start and on every
 * register-device run:
 *
 *   1. it reads the device key and secret out of each startup file;
 *   2. it makes sure the credentials file holds a secret FIRST (writing it, 0600, when it does not);
 *   3. only then it drops the Provian credentials marker block and every other line that sets
 *      PROVIAN_DEVICE_SECRET, leaving every other byte of the file, its mode and its inode
 *      (a symlinked dotfile stays a symlink) as they were.
 *
 * When the secret cannot be secured in the credentials file first (no device key anywhere, a
 * credentials file that exists but cannot be read safely, a malformed value), the startup file is
 * left exactly as it is: removing it would cut the device off. Running it again changes nothing.
 * It never prints or logs a secret, only which files it changed.
 */

import * as fs from 'fs';
import * as path from 'path';
import { homedir } from 'os';
import { randomBytes } from 'crypto';
import {
  getCredentialsPath,
  readCredentialsFile,
  writeCredentialsFile,
  type ProvianCredentials,
} from './credentials';

export const CREDS_START_MARKER = '# --- Provian Device Credentials Start ---';
export const CREDS_END_MARKER = '# --- Provian Device Credentials End ---';

/** Every startup file a Provian release or its docs ever pointed a device secret at. */
export const SHELL_STARTUP_FILES: readonly string[] = [
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.bashrc',
  '.bash_profile',
  '.profile',
  path.join('.config', 'fish', 'config.fish'),
];

const DEVICE_KEY = /^pdk_[a-f0-9]{32}$/;
const DEVICE_SECRET = /^pds_[a-f0-9]{64}$/;
const DEVICE_ID = /^dev_[a-f0-9]{64}$/;

/** `export NAME=value`, `NAME=value`, or fish `set -gx NAME value`, value optionally quoted. */
function assignment(name: string): RegExp {
  return new RegExp(
    `^[ \\t]*(?:(?:export[ \\t]+)?${name}[ \\t]*=|set[ \\t]+(?:-[A-Za-z]+[ \\t]+)*${name}[ \\t]+)[ \\t]*(["']?)([^"'\\s]*)\\1[ \\t]*(?:#.*)?\\r?$`,
  );
}
const SECRET_LINE = assignment('PROVIAN_DEVICE_SECRET');
const KEY_LINE = assignment('PROVIAN_DEVICE_KEY');
const ID_LINE = assignment('PROVIAN_DEVICE_ID');
const RELAY_LINE = assignment('PROVIAN_RELAY_URL');
/** Any line that mentions the secret's name. */
const MENTIONS_SECRET = /PROVIAN_DEVICE_SECRET/;
/** A device secret's value, wherever it appears on a line. */
const SECRET_VALUE = /pds_[a-f0-9]{64}/;

export type StartupFileOutcome =
  | { file: string; status: 'moved' }
  | { file: string; status: 'kept'; reason: string };

export interface DeviceSecretMigrationResult {
  /** Files that held a device secret, and what happened to each. */
  files: StartupFileOutcome[];
  /** True when this run wrote the secret into the credentials file. */
  credentialsWritten: boolean;
}

interface Line { text: string; drop: boolean }

/** Split into lines that keep their own terminators, so a join restores the bytes exactly. */
function splitKeepingEnds(content: string): string[] {
  return content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function valueOf(re: RegExp, text: string): string | undefined {
  const m = re.exec(text.replace(/\n$/, ''));
  return m ? m[2] : undefined;
}

interface Scan {
  lines: Line[];
  secrets: string[];
  keys: string[];
  deviceId?: string;
  relayUrl?: string;
  /** A line mentions the secret in a form this cannot parse, so the file is left alone. */
  unparsed: boolean;
}

function scan(content: string): Scan {
  const lines: Line[] = splitKeepingEnds(content).map((text) => ({ text, drop: false }));
  const out: Scan = { lines, secrets: [], keys: [], unparsed: false };
  const start = lines.findIndex((l) => l.text.replace(/\r?\n$/, '') === CREDS_START_MARKER);
  const endRel = start === -1 ? -1 : lines.slice(start + 1).findIndex((l) => l.text.replace(/\r?\n$/, '') === CREDS_END_MARKER);
  if (start !== -1 && endRel !== -1) {
    for (let i = start; i <= start + 1 + endRel; i += 1) {
      lines[i].drop = true;
      const key = valueOf(KEY_LINE, lines[i].text);
      if (key) out.keys.push(key);
      const id = valueOf(ID_LINE, lines[i].text);
      if (id) out.deviceId = id;
      const relay = valueOf(RELAY_LINE, lines[i].text);
      if (relay) out.relayUrl = relay;
    }
  }
  for (const line of lines) {
    if (!MENTIONS_SECRET.test(line.text)) continue;
    const secret = valueOf(SECRET_LINE, line.text);
    if (secret === undefined) {
      // Inside the marker block every line goes. Outside it, a line that only refers to the
      // variable (an old OTel header's `$PROVIAN_DEVICE_SECRET`) holds no secret and stays; one
      // that carries a secret's value in a form that is not a plain assignment (`export A=1
      // PROVIAN_DEVICE_SECRET=…`) is not ours to rewrite, so the whole file is left alone.
      if (!line.drop && SECRET_VALUE.test(line.text)) out.unparsed = true;
      continue;
    }
    line.drop = true;
    if (secret) out.secrets.push(secret);
  }
  if (out.keys.length === 0) {
    for (const line of lines) {
      const key = valueOf(KEY_LINE, line.text);
      if (key) out.keys.push(key);
    }
  }
  return out;
}

/** Replace a file's bytes in place of its real path, keeping its mode (and so a symlink stays one). */
function rewritePreservingMode(file: string, bytes: Buffer): void {
  const real = fs.realpathSync(file);
  const mode = fs.statSync(real).mode & 0o7777;
  const temp = path.join(path.dirname(real), `.${path.basename(real)}.provian-${randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(temp, mode);
    fs.renameSync(temp, real);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch { /* already gone */ }
    throw err;
  }
}

export interface DeviceSecretMigrationOptions {
  home?: string;
  credentialsPath?: string;
  /** Receives one line per changed or kept file. Never given a secret. */
  log?: (line: string) => void;
}

/**
 * Move any device secret out of the shell startup files into the 0600 credentials file.
 * Never throws: a file it cannot handle is reported as kept and left untouched.
 */
export function migrateDeviceSecretOutOfProfiles(opts: DeviceSecretMigrationOptions = {}): DeviceSecretMigrationResult {
  const home = opts.home ?? homedir();
  const credentialsPath = opts.credentialsPath ?? getCredentialsPath();
  const log = opts.log ?? (() => {});
  const result: DeviceSecretMigrationResult = { files: [], credentialsWritten: false };

  for (const relative of SHELL_STARTUP_FILES) {
    const file = path.join(home, relative);
    const display = `~/${relative}`;
    let raw: Buffer;
    try {
      if (!fs.statSync(file).isFile()) continue;
      raw = fs.readFileSync(file);
    } catch {
      continue;
    }
    // latin1 maps every byte to one code unit and back, so the untouched lines round-trip exactly.
    const content = raw.toString('latin1');
    if (!MENTIONS_SECRET.test(content)) continue;
    const found = scan(content);
    if (found.unparsed) {
      result.files.push({ file: display, status: 'kept', reason: 'a line sets the device secret in a form Provian does not rewrite' });
      log(`  ${display} sets PROVIAN_DEVICE_SECRET in a form Provian does not rewrite. Remove that line by hand; the secret already lives in ${credentialsPath}.`);
      continue;
    }
    if (!found.lines.some((l) => l.drop)) continue;

    const secured = secureSecret(credentialsPath, found);
    if (secured.ok === false) {
      result.files.push({ file: display, status: 'kept', reason: secured.reason });
      log(`  The device secret in ${display} stays there for now: ${secured.reason}.`);
      continue;
    }
    if (secured.wrote) result.credentialsWritten = true;

    const next = Buffer.from(found.lines.filter((l) => !l.drop).map((l) => l.text).join(''), 'latin1');
    try {
      rewritePreservingMode(file, next);
    } catch {
      result.files.push({ file: display, status: 'kept', reason: 'the file could not be rewritten' });
      log(`  Could not rewrite ${display}; its device secret stays there for now.`);
      continue;
    }
    result.files.push({ file: display, status: 'moved' });
    log(`  Moved the device secret out of ${display} (it lives only in ${credentialsPath}, mode 0600).`);
  }
  return result;
}

/**
 * Make sure the credentials file holds a device secret before any startup-file line is removed.
 * The file, when it already holds one, is the authority and is left alone.
 */
function secureSecret(credentialsPath: string, found: Scan): { ok: true; wrote: boolean } | { ok: false; reason: string } {
  const present = fs.existsSync(credentialsPath);
  const current = present ? readCredentialsFile(credentialsPath) : null;
  if (present && current === null) {
    return { ok: false, reason: `${credentialsPath} exists but is not a private (0600) credentials file Provian can read` };
  }
  if (current?.deviceKey && current.deviceSecret && DEVICE_SECRET.test(current.deviceSecret)) {
    return { ok: true, wrote: false };
  }
  const secret = found.secrets.find((s) => DEVICE_SECRET.test(s));
  if (!secret) return { ok: false, reason: 'no well-formed device secret to keep' };
  if (new Set(found.secrets).size > 1) return { ok: false, reason: 'the file sets more than one device secret' };
  const deviceKey = current?.deviceKey ?? found.keys.find((k) => DEVICE_KEY.test(k));
  if (!deviceKey || !DEVICE_KEY.test(deviceKey)) return { ok: false, reason: 'no device key to keep beside it' };
  const deviceId = current?.deviceId ?? (found.deviceId && DEVICE_ID.test(found.deviceId) ? found.deviceId : undefined);
  const relayUrl = current?.relayUrl
    ?? (found.relayUrl && /^https:\/\/[A-Za-z0-9.\-:]+\/?$/.test(found.relayUrl) ? found.relayUrl : 'https://api.provian.ai');
  const next: ProvianCredentials = {
    ...(current ?? {}),
    deviceKey,
    deviceSecret: secret,
    relayUrl,
    ...(deviceId ? { deviceId } : {}),
  };
  try {
    writeCredentialsFile(next, credentialsPath);
  } catch {
    return { ok: false, reason: `the secret could not be written to ${credentialsPath}` };
  }
  const reread = readCredentialsFile(credentialsPath);
  if (reread?.deviceSecret !== secret) return { ok: false, reason: `${credentialsPath} did not read back` };
  return { ok: true, wrote: true };
}
