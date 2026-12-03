/**
 * Windows: the provian command is `provian.cmd`, which runs in PowerShell and cmd alike, and every
 * command line Provian prints for Windows is one PowerShell runs as printed.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ensureProvianShim, provianCmdShimContent, provianShimContent, provianShimPath, SHIM_ENV } from './provian-shim';
import { cliCommand, cliPrefix, HOSTED_CLI_PREFIX, HOSTED_CLI_PREFIX_WINDOWS } from './cli-command';

const NODE = 'C:\\Users\\Pat Lee\\.provian\\node\\node-v22.23.2-win-x64\\node.exe';

/** Would PowerShell run this line as printed? A quoted path needs the call operator, and a POSIX sh file is a document to it. */
function powershellRuns(line: string): boolean {
  if (/^"/.test(line)) return false; // a quoted string at the start of a line is an expression, not a command
  if (/\/\.provian\/bin\/provian"/.test(line)) return false; // the extensionless POSIX wrapper
  return /^& "[^"]+\.(cmd|exe)"/.test(line) || /^provian(\s|$)/.test(line);
}

describe('the Windows wrapper', () => {
  it('is provian.cmd: marks the command, runs the absolute runtime on the bundle with every argument, keeps node\'s exit code', () => {
    const text = provianCmdShimContent('C:\\Users\\Pat Lee\\.provian\\agent.js', NODE);
    expect(text.split('\r\n')).toEqual([
      '@echo off',
      expect.stringContaining('rem Provian agent verbs'),
      expect.stringContaining('rem Marks a command'),
      'setlocal',
      `set "${SHIM_ENV}=1"`,
      `"${NODE}" "C:\\Users\\Pat Lee\\.provian\\agent.js" %*`,
      'exit /b %ERRORLEVEL%',
      '',
    ]);
  });

  it('doubles a percent sign in a path so cmd does not expand it', () => {
    expect(provianCmdShimContent('C:\\a%b\\agent.js', 'C:\\n%x\\node.exe')).toContain('"C:\\n%%x\\node.exe" "C:\\a%%b\\agent.js" %*');
  });

  it('is written as provian.cmd on Windows, replacing the POSIX file an earlier install left there', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-shim-win-'));
    const bundle = path.join(home, '.provian', 'agent.js');
    fs.mkdirSync(path.join(home, '.provian', 'bin'), { recursive: true });
    const posix = path.join(home, '.provian', 'bin', 'provian');
    fs.writeFileSync(posix, provianShimContent(bundle, '/x/node'));
    expect(ensureProvianShim(bundle, home, NODE, 'win32')).toBe('installed');
    expect(provianShimPath(home, 'win32')).toBe(path.join(home, '.provian', 'bin', 'provian.cmd'));
    expect(fs.readFileSync(provianShimPath(home, 'win32'), 'utf8')).toBe(provianCmdShimContent(bundle, NODE));
    expect(fs.existsSync(posix)).toBe(false);
    expect(ensureProvianShim(bundle, home, NODE, 'win32')).toBe('unchanged');
  });

  it('RED control: a file named provian that is not Provian\'s own wrapper is left alone', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-shim-win-'));
    const bundle = path.join(home, '.provian', 'agent.js');
    fs.mkdirSync(path.join(home, '.provian', 'bin'), { recursive: true });
    const mine = path.join(home, '.provian', 'bin', 'provian');
    fs.writeFileSync(mine, '#!/bin/sh\necho my own script\n');
    ensureProvianShim(bundle, home, NODE, 'win32');
    expect(fs.existsSync(mine)).toBe(true);
  });

  it('macOS and Linux keep the POSIX wrapper', () => {
    expect(provianShimPath('/home/u', 'linux')).toBe(path.join('/home/u', '.provian', 'bin', 'provian'));
  });
});

describe('every command Provian prints on Windows runs in PowerShell', () => {
  it('RED control: the POSIX form (and a bare quoted path) is not a PowerShell command', () => {
    expect(powershellRuns(`${HOSTED_CLI_PREFIX} repair`)).toBe(false);
    expect(powershellRuns('"C:\\Users\\x\\.provian\\bin\\provian.cmd" repair')).toBe(false);
  });

  it('the hosted prefix on Windows calls provian.cmd with the call operator', () => {
    expect(cliPrefix(true, 'win32')).toBe(HOSTED_CLI_PREFIX_WINDOWS);
    for (const verb of ['repair', 'doctor', 'observe --if-not-running', 'fleet-code', 'help']) {
      expect(powershellRuns(cliCommand(verb, true, 'win32'))).toBe(true);
    }
    expect(cliPrefix(true, 'darwin')).toBe(HOSTED_CLI_PREFIX);
    expect(cliPrefix(true, 'linux')).toBe(HOSTED_CLI_PREFIX);
  });
});

describe('no message printed to people hard-codes the POSIX wrapper', () => {
  /** Source lines that print the POSIX wrapper path literally (comments, sh scripts and tests excluded). */
  function literalWrapperLines(text: string): string[] {
    return text.split('\n').filter((l) => l.includes('"$HOME/.provian/bin/provian"') && !/^\s*(\*|\/\/|\/\*)/.test(l));
  }
  // Printed to people or agents; restart-hook.ts (sh startup lines) and the post-commit sh template
  // are POSIX shell code and stay POSIX; cli-command.ts holds the one POSIX constant.
  const printed = [
    'act-verbs.ts', 'bootstrap-flow.ts', 'commons-messaging.ts', 'witness-setup.ts', 'scripts/bootstrap.ts',
    'scripts/process-lane.ts', 'observer/capture-health.ts', 'observer/plugins/process-lane/ProcessLanePlugin.ts',
  ];

  it('RED control: a literal wrapper line is found', () => {
    expect(literalWrapperLines("  'Run as:  \"$HOME/.provian/bin/provian\" <command>',")).toHaveLength(1);
    expect(literalWrapperLines(' * `"$HOME/.provian/bin/provian" doctor` in a comment')).toHaveLength(0);
  });

  it.each(printed)('%s renders the wrapper through cliPrefix', (file) => {
    const text = fs.readFileSync(path.join(__dirname, file), 'utf8');
    expect(literalWrapperLines(text)).toEqual([]);
    expect(text).toContain('cliPrefix(true)');
  });
});
