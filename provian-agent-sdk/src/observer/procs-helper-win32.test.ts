/**
 * The Windows process reader's cache rules, and (on Windows) the real script.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { PROCS_HELPER_WIN32_SCRIPT, procsHelperWin32EncodedCommand } from './procs-helper-win32';
import { sharedProcessTable, stopSharedProcessTable } from './process-table';
import { spawn, execFileSync } from '../quiet-child';

afterAll(() => stopSharedProcessTable());

describe('the cache keeps a command line only for the process it was read for', () => {
  const procs = PROCS_HELPER_WIN32_SCRIPT.slice(PROCS_HELPER_WIN32_SCRIPT.indexOf('function Procs'), PROCS_HELPER_WIN32_SCRIPT.indexOf('function Owner'));

  it('is keyed by image name and start time, so a pid reused by a new process is read again (RED: name alone)', () => {
    expect(procs).toMatch(/\$keys\[\$p\.Id\] = \$p\.ProcessName \+ '\|' \+ \(StartKey \$p\)/);
    expect(procs).toMatch(/\$c\.k -ne \$keys\[\$p\.Id\]/);
    expect(PROCS_HELPER_WIN32_SCRIPT).toMatch(/function StartKey\(\$p\) \{ try \{ \$t = \$p\.StartTime;/);
    // RED: the earlier rule compared the image name only.
    expect(procs).not.toMatch(/\$c\.n -ne \$p\.ProcessName/);
  });

  it('a process Win32_Process did not answer for is listed without a command line and asked again after 30 s, never kept so', () => {
    expect(PROCS_HELPER_WIN32_SCRIPT).toContain('$retryTicks = 30 * 10000000');
    expect(procs).toMatch(/if \(-not \$got\.ContainsKey\(\$k\)\) \{ \$cache\[\$k\] = @\{ k = \$keys\[\$k\]; x = \$now \+ \$retryTicks;/);
    expect(procs).toMatch(/\(\$c\.x -gt 0 -and \$now -ge \$c\.x\)/);
    // A real answer is kept with no expiry.
    expect(procs).toMatch(/\$got\[\$k\] = \$true; \$cache\[\$k\] = @\{ k = \$keys\[\$k\]; x = 0;/);
  });

  it('starts no other program (RED: any process-starting cmdlet or executable)', () => {
    expect(PROCS_HELPER_WIN32_SCRIPT).not.toMatch(/Start-Process|Invoke-Expression|\biex\b|cmd(\.exe)? \/c|netstat|tasklist|wmic|\.exe['"]? /i);
    expect(Buffer.from(procsHelperWin32EncodedCommand(), 'base64').toString('utf16le')).toBe(PROCS_HELPER_WIN32_SCRIPT);
  });
});

describe.runIf(process.platform === 'win32')('Windows: the real reader', () => {
  it('the cache key carries the process\'s start time (RED: a key that ignores it is empty here)', () => {
    const def = PROCS_HELPER_WIN32_SCRIPT.slice(PROCS_HELPER_WIN32_SCRIPT.indexOf('function StartKey'), PROCS_HELPER_WIN32_SCRIPT.indexOf('\n', PROCS_HELPER_WIN32_SCRIPT.indexOf('function StartKey')));
    const ps = `${def}\n$p = Get-Process -Id $PID\nStartKey $p\n[string]$p.StartTime.ToUniversalTime().Ticks`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' }).trim().split(/\r?\n/);
    expect(out[0]).toMatch(/^\d{15,}$/);
    expect(out[0]).toBe(out[1]);
  });

  it('reads a new process\'s command line, and the next process is read for itself', async () => {
    const t = sharedProcessTable('win32')!;
    const mark = `provian-proof-${Date.now()}`;
    const a = spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)', mark, 'a'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 500));
      const snap = await t.read();
      expect(snap!.rows.find((r) => r.pid === a.pid)?.cmdline).toContain(`${mark} a`);
    } finally { a.kill(); }
    await new Promise((r) => setTimeout(r, 300));
    const b = spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)', mark, 'b'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 500));
      const snap = await t.read();
      expect(snap!.rows.some((r) => r.pid === a.pid && r.cmdline?.includes(`${mark} a`))).toBe(false);
      expect(snap!.rows.find((r) => r.pid === b.pid)?.cmdline).toContain(`${mark} b`);
    } finally { b.kill(); }
  });
});
