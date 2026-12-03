/**
 * The observer's OS service layer on each platform:
 * - Windows: the task is one an ordinary user may register for themselves (a logon trigger and a
 *   principal naming THIS user), and when Task Scheduler still refuses, the Run-key start runs the
 *   observer in the same headless console;
 * - Linux: a systemd user service keeps running after logout only when the user lingers, so the
 *   install turns linger on and says plainly when it cannot;
 * - every platform: uninstall takes back the OTLP endpoint it published, only where it is still ours.
 * Each guard has its RED control.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildWindowsObserverTaskXml, windowsTaskUserId, windowsTaskIsQuiet, buildWindowsRunKeyCommand,
  ensureLinger, lingerNote, type LingerDeps,
  buildSessionOtelPublishPlan, buildSessionOtelUnpublishPlan, sessionOtelHoldsOurs, unpublishSessionOtelEndpoint,
  recordServiceState, readServiceState, SESSION_OTEL_ENV_KEY, type SessionOtelPublishCommand,
} from './service';

const CONHOST = 'C:\\Windows\\System32\\conhost.exe';
const NODE = 'C:\\Users\\Pat Lee\\.provian\\node\\node-v22.23.2-win-x64\\node.exe';
const BUNDLE = 'C:\\Users\\Pat Lee\\.provian\\agent.js';

/** What Task Scheduler refuses an ordinary (non-elevated) user: a logon trigger for any user. */
function needsAdministrator(xml: string): string | null {
  const logon = /<LogonTrigger>([\s\S]*?)<\/LogonTrigger>/.exec(xml)?.[1] ?? null;
  if (logon !== null && !/<UserId>[^<]+<\/UserId>/.test(logon)) return 'logon trigger for every user';
  if (/<RunLevel>HighestAvailable<\/RunLevel>/.test(xml)) return 'highest privileges';
  if (/<LogonType>(Password|S4U|ServiceAccount)<\/LogonType>/.test(xml)) return 'not an interactive token';
  const principalUser = /<Principal id="Author">\s*<UserId>([^<]+)<\/UserId>/.exec(xml)?.[1];
  const triggerUser = /<LogonTrigger>[\s\S]*?<UserId>([^<]+)<\/UserId>/.exec(xml)?.[1];
  if (principalUser !== triggerUser) return 'trigger and principal name different users';
  return null;
}

describe('Windows: the observer task is registrable without administrator rights', () => {
  const xml = buildWindowsObserverTaskXml(NODE, [BUNDLE, 'observe', '--if-not-running'], 'C:\\Users\\Pat Lee', CONHOST, 'DESKTOP-1\\Pat Lee');

  it('RED control: the task written before (a logon trigger with no user) needs an administrator', () => {
    const anyUser = buildWindowsObserverTaskXml(NODE, [BUNDLE, 'observe'], 'C:\\Users\\x', CONHOST, null);
    expect(needsAdministrator(anyUser)).toBe('logon trigger for every user');
    expect(needsAdministrator(xml.replace('LeastPrivilege', 'HighestAvailable'))).toBe('highest privileges');
  });

  it('names this user in the logon trigger and the principal: interactive, least privilege', () => {
    expect(needsAdministrator(xml)).toBeNull();
    expect(xml).toContain('<UserId>DESKTOP-1\\Pat Lee</UserId>');
    expect(xml).toMatch(/<Principal id="Author">\s*<UserId>DESKTOP-1\\Pat Lee<\/UserId>\s*<LogonType>InteractiveToken<\/LogonType>\s*<RunLevel>LeastPrivilege<\/RunLevel>/);
  });

  it('keeps the every-minute restart and the headless console (still the quiet task)', () => {
    expect(windowsTaskIsQuiet(xml)).toBe(true);
    expect(xml).toContain('<Repetition><Interval>PT1M</Interval>');
  });

  it('escapes a user name that carries XML metacharacters', () => {
    const odd = buildWindowsObserverTaskXml(NODE, [BUNDLE], 'C:\\x', CONHOST, 'DOM\\a&b<c>');
    expect(odd).toContain('<UserId>DOM\\a&amp;b&lt;c&gt;</UserId>');
    expect(odd).not.toContain('a&b<c>');
  });

  it('the user is DOMAIN\\name from the session, the bare name without a domain, none without a name', () => {
    expect(windowsTaskUserId({ USERDOMAIN: 'AzureAD', USERNAME: 'PatLee' })).toBe('AzureAD\\PatLee');
    expect(windowsTaskUserId({ USERNAME: 'pat' })).toBe('pat');
    expect(windowsTaskUserId({ USERDOMAIN: 'X' })).toBeNull();
  });

  it('the Run-key start runs the observer inside the headless console, never node.exe in a window', () => {
    const cmd = buildWindowsRunKeyCommand({ command: NODE, args: [BUNDLE, 'observe'] }, CONHOST);
    expect(cmd).toBe(`"${CONHOST}" --headless "${NODE}" "${BUNDLE}" "observe" "--if-not-running" "--supervisor" "detached"`);
    // RED control: a Run value that starts node.exe directly would open a console window at login.
    expect(cmd.startsWith(`"${NODE}"`)).toBe(false);
  });
});

describe('Linux: the systemd user service keeps running after logout (linger)', () => {
  function fakeLoginctl(state: { linger: boolean; allowEnable: boolean; present?: boolean }): LingerDeps & { calls: string[][] } {
    const calls: string[][] = [];
    return {
      calls,
      run(args) {
        calls.push([...args]);
        if (state.present === false) return { status: null, stdout: '' };
        if (args[0] === 'show-user') return { status: 0, stdout: state.linger ? 'yes\n' : 'no\n' };
        if (args[0] === 'enable-linger') {
          if (!state.allowEnable) return { status: 1, stdout: '' };
          state.linger = true;
          return { status: 0, stdout: '' };
        }
        return { status: 1, stdout: '' };
      },
    };
  }

  it('turns linger on for this user when it is off and the system allows it', () => {
    const d = fakeLoginctl({ linger: false, allowEnable: true });
    expect(ensureLinger('sam', d)).toBe('enabled');
    expect(d.calls).toContainEqual(['enable-linger', 'sam']);
  });

  it('leaves linger alone when it is already on', () => {
    const d = fakeLoginctl({ linger: true, allowEnable: true });
    expect(ensureLinger('sam', d)).toBe('already');
    expect(d.calls.some((c) => c[0] === 'enable-linger')).toBe(false);
  });

  it('RED control: a refused or missing loginctl is reported, never taken for success', () => {
    expect(ensureLinger('sam', fakeLoginctl({ linger: false, allowEnable: false }))).toBe('refused');
    expect(ensureLinger('sam', fakeLoginctl({ linger: false, allowEnable: true, present: false }))).toBe('unavailable');
    // An "enabled" answer that did not take (still not lingering afterwards) is refused.
    const lying: LingerDeps = { run: (a) => (a[0] === 'show-user' ? { status: 0, stdout: 'no' } : { status: 0, stdout: '' }) };
    expect(ensureLinger('sam', lying)).toBe('refused');
    expect(ensureLinger('', fakeLoginctl({ linger: false, allowEnable: true }))).toBe('unavailable');
    expect(ensureLinger('a b; rm', fakeLoginctl({ linger: false, allowEnable: true }))).toBe('unavailable');
  });

  it('says what happens at logout, and the exact command, only when linger is not on', () => {
    expect(lingerNote('enabled', 'sam')).toBeNull();
    expect(lingerNote('already', 'sam')).toBeNull();
    expect(lingerNote('refused', 'sam')).toContain('sudo loginctl enable-linger sam');
    expect(lingerNote('unavailable', 'sam')).toContain('stop when you log out');
  });
});

describe('uninstall takes back the session-wide OTLP endpoint', () => {
  const endpoint = 'http://localhost:4318';

  it('each platform has an undo for every publish step', () => {
    for (const plat of ['darwin', 'linux', 'win32']) {
      const pub = buildSessionOtelPublishPlan(4318, plat, '/home/u');
      const unpub = buildSessionOtelUnpublishPlan(4318, plat, '/home/u');
      expect(unpub.steps.length).toBe(pub.commands.length);
      expect(unpub.files).toEqual(pub.files);
    }
    expect(buildSessionOtelUnpublishPlan(4318, 'win32').steps[0].unset.args).toEqual(['delete', 'HKCU\\Environment', '/v', SESSION_OTEL_ENV_KEY, '/f']);
  });

  it('recognises Provian\'s value in each platform\'s read output, and nothing else', () => {
    expect(sessionOtelHoldsOurs(`${endpoint}\n`, endpoint)).toBe(true);
    expect(sessionOtelHoldsOurs(`HOME=/home/u\n${SESSION_OTEL_ENV_KEY}=${endpoint}\n`, endpoint)).toBe(true);
    expect(sessionOtelHoldsOurs(`\r\nHKEY_CURRENT_USER\\Environment\r\n    ${SESSION_OTEL_ENV_KEY}    REG_SZ    ${endpoint}\r\n`, endpoint)).toBe(true);
    // RED control: the person's own collector, or another variable holding our URL, is left alone.
    expect(sessionOtelHoldsOurs('https://collector.example:4318\n', endpoint)).toBe(false);
    expect(sessionOtelHoldsOurs(`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${endpoint}\n`, endpoint)).toBe(false);
    expect(sessionOtelHoldsOurs(`${SESSION_OTEL_ENV_KEY}=https://collector.example\n`, endpoint)).toBe(false);
  });

  function fakeDeps(readOut: string | null, files: Record<string, string> = {}) {
    const ran: SessionOtelPublishCommand[] = [];
    const removed: string[] = [];
    return {
      ran, removed,
      deps: {
        run(cmd: SessionOtelPublishCommand) { ran.push(cmd); return cmd.args.includes('unsetenv') || cmd.args.includes('unset-environment') || cmd.args.includes('delete') ? '' : readOut; },
        readFile(p: string) { return files[p] ?? null; },
        removeFile(p: string) { removed.push(p); },
      },
    };
  }

  it.each(['darwin', 'linux', 'win32'])('%s: removes the endpoint when it is still ours', (plat) => {
    const conf = path.join('/home/u', '.config', 'environment.d', 'provian-otel.conf');
    const out = plat === 'darwin' ? `${endpoint}\n` : plat === 'linux' ? `${SESSION_OTEL_ENV_KEY}=${endpoint}\n` : `    ${SESSION_OTEL_ENV_KEY}    REG_SZ    ${endpoint}\n`;
    const f = fakeDeps(out, { [conf]: `${SESSION_OTEL_ENV_KEY}=${endpoint}\n` });
    const removed = unpublishSessionOtelEndpoint(4318, plat, '/home/u', f.deps);
    expect(removed.length).toBe(plat === 'linux' ? 2 : 1);
    expect(f.ran.some((c) => ['unsetenv', 'unset-environment', 'delete'].some((v) => c.args.includes(v)))).toBe(true);
    if (plat === 'linux') expect(f.removed).toEqual([conf]);
  });

  it('RED control: a value the person changed, or an edited environment.d file, is left in place', () => {
    const conf = path.join('/home/u', '.config', 'environment.d', 'provian-otel.conf');
    const f = fakeDeps(`${SESSION_OTEL_ENV_KEY}=https://mine.example\n`, { [conf]: `${SESSION_OTEL_ENV_KEY}=https://mine.example\n` });
    expect(unpublishSessionOtelEndpoint(4318, 'linux', '/home/u', f.deps)).toEqual([]);
    expect(f.ran.some((c) => c.args.includes('unset-environment'))).toBe(false);
    expect(f.removed).toEqual([]);
  });
});

describe('service state for doctor', () => {
  it('records the linger outcome, the Windows startup and the notes, and reads them back', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'provian-svc-state-')), 'service-state.json');
    recordServiceState({ method: 'systemd', linger: 'refused', notes: ['stops at logout'] }, file, 'linux');
    expect(readServiceState(file)).toMatchObject({ platform: 'linux', method: 'systemd', linger: 'refused', notes: ['stops at logout'] });
    recordServiceState({ method: 'detached', windowsStartup: 'run_key' }, file, 'win32');
    expect(readServiceState(file)).toMatchObject({ platform: 'win32', method: 'detached', windows_startup: 'run_key' });
    // RED control: a missing or malformed file is no state, not a guess.
    fs.writeFileSync(file, '{"nope":1}');
    expect(readServiceState(file)).toBeNull();
    expect(readServiceState(path.join(path.dirname(file), 'absent.json'))).toBeNull();
  });
});

describe('Windows: an install that never got a login start heals on the next daemon start', () => {
  const DAY = 24 * 60 * 60 * 1000;
  function rig(state: { task: boolean; runKey: boolean; last: number | null; installResult?: 'scheduled_task' | 'run_key' | null }) {
    const calls = { install: 0, marked: [] as number[] };
    return {
      calls,
      deps: {
        platform: 'win32' as const,
        now: () => 10 * DAY,
        lastCheckedAtMs: () => state.last,
        markChecked: (at: number) => { calls.marked.push(at); },
        taskExists: () => state.task,
        runKeyExists: () => state.runKey,
        install: () => {
          calls.install += 1;
          const w = state.installResult === undefined ? 'scheduled_task' : state.installResult;
          return w ? { method: 'scheduled_task' as const, windowsStartup: w } : { method: 'detached' as const };
        },
        log: () => { /* quiet */ },
      },
    };
  }

  it('RED control: no task and no Run key → the startup is installed, once, and the check is marked', async () => {
    const { healWindowsStartupOnce } = await import('./service.js');
    const r = rig({ task: false, runKey: false, last: null });
    expect(healWindowsStartupOnce(r.deps)).toBe('installed');
    expect(r.calls.install).toBe(1);
    expect(r.calls.marked).toEqual([10 * DAY]);
  });

  it('a task or a Run-key entry already there → nothing is installed', async () => {
    const { healWindowsStartupOnce } = await import('./service.js');
    for (const present of [{ task: true, runKey: false }, { task: false, runKey: true }]) {
      const r = rig({ ...present, last: null });
      expect(healWindowsStartupOnce(r.deps)).toBe('present');
      expect(r.calls.install).toBe(0);
    }
  });

  it('checked within the last day → not even looked at; a day later → checked again', async () => {
    const { healWindowsStartupOnce } = await import('./service.js');
    const recent = rig({ task: false, runKey: false, last: 10 * DAY - 60_000 });
    expect(healWindowsStartupOnce(recent.deps)).toBe('checked_recently');
    expect(recent.calls.install).toBe(0);
    const old = rig({ task: false, runKey: false, last: 9 * DAY - 1 });
    expect(healWindowsStartupOnce(old.deps)).toBe('installed');
    expect(old.calls.install).toBe(1);
  });

  it('Task Scheduler and the Run key both refusing is reported as failed, and marked (tried again tomorrow)', async () => {
    const { healWindowsStartupOnce } = await import('./service.js');
    const r = rig({ task: false, runKey: false, last: null, installResult: null });
    expect(healWindowsStartupOnce(r.deps)).toBe('failed');
    expect(r.calls.marked.length).toBe(1);
  });

  it('other platforms never look', async () => {
    const { healWindowsStartupOnce } = await import('./service.js');
    const r = rig({ task: false, runKey: false, last: null });
    expect(healWindowsStartupOnce({ ...r.deps, platform: 'darwin' })).toBe('not_windows');
    expect(r.calls.install).toBe(0);
  });

  it('the running daemon calls it once per start, beside the other start-time heals (not on a timer)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'run-daemon.ts'), 'utf8');
    const calls = src.split('healWindowsStartupOnce()').length - 1;
    expect(calls).toBe(1);
    const at = src.indexOf('healWindowsStartupOnce()');
    expect(src.slice(at - 200, at)).toContain('repointUnitsAfterHeal(healedFromNode, process.execPath);');
    expect(/setInterval\([^)]*healWindowsStartupOnce/.test(src)).toBe(false);
  });
});
