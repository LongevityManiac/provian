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

  it('is keyed by image name, and the start time is checked again every 30 s, so a pid reused by a new process is read again', () => {
    expect(PROCS_HELPER_WIN32_SCRIPT).toContain('$recheckTicks = 30 * 10000000');
    expect(PROCS_HELPER_WIN32_SCRIPT).toMatch(/function StartTicks\(\$p\) \{ try \{ \$t = \$p\.StartTime;/);
    // A new pid, or one now running a different image, is read at once.
    expect(procs).toMatch(/if \(\$null -eq \$c -or \$c\.n -ne \$p\.ProcessName\) \{ \$ticks\[\$p\.Id\] = StartTicks \$p; \$miss\.Add\(\$p\.Id\); continue \}/);
    // A known pid has its start time compared again once its 30 s are up; a different start time is a new process.
    expect(procs).toMatch(/if \(\$now -ge \$c\.c\) \{\s*\$t = StartTicks \$p\s*if \(\$t -ne \$c\.t\) \{ \$ticks\[\$p\.Id\] = \$t; \$miss\.Add\(\$p\.Id\); continue \}\s*\$c\.c = \$now \+ \$recheckTicks/);
  });

  it('reads a start time only for a new process or one whose 30 s are up, never every process on every pass (RED: the costly per-pass read)', () => {
    // Reading StartTime for every process on every pass cost about 130-260 ms of CPU per read on Windows
    // Server 2022 (most of it exceptions for processes a user cannot open); the cached reader costs ~7 ms.
    const readsOnlyWhenDue = (body: string): boolean => {
      const calls = [...body.matchAll(/StartTicks \$p/g)].map((m) => m.index ?? -1);
      const newPid = body.indexOf('$c.n -ne $p.ProcessName');
      const due = body.indexOf('if ($now -ge $c.c)');
      return calls.length === 2 && newPid >= 0 && due > newPid && calls[0] > newPid && calls[0] < due && calls[1] > due
        && !/foreach \(\$p in \$live\) \{[^}]*\$p\.StartTime/.test(body);
    };
    expect(readsOnlyWhenDue(procs)).toBe(true);
    // In-suite RED: the earlier shape, which keyed every process by its start time on every pass, fails the same rule.
    const perPass = "foreach ($p in $live) {\n  if ($p.Id -le 0) { continue }\n  $keys[$p.Id] = $p.ProcessName + '|' + (StartTicks $p)\n  $c = $cache[$p.Id]\n  if ($null -eq $c -or $c.k -ne $keys[$p.Id]) { $miss.Add($p.Id) }\n}";
    expect(readsOnlyWhenDue(perPass)).toBe(false);
  });

  it('a process Win32_Process did not answer for is listed without a command line and asked again after 30 s, never kept so', () => {
    expect(PROCS_HELPER_WIN32_SCRIPT).toContain('$retryTicks = 30 * 10000000');
    expect(procs).toMatch(/if \(-not \$got\.ContainsKey\(\$k\)\) \{ \$cache\[\$k\] = @\{ n = \$seen\[\$k\]; t = \$ticks\[\$k\]; c = \$now \+ \$recheckTicks; x = \$now \+ \$retryTicks;/);
    expect(procs).toMatch(/\(\$c\.x -gt 0 -and \$now -ge \$c\.x\)/);
    // Only the pids asked about this pass take a row from the answer: on a full Win32_Process read (more than
    // 40 asked), a cached pid keeps its entry; keyed on $seen it would take a row with no start time and be
    // read again at every recheck.
    const onlyAsked = /foreach \(\$r in \$rows\) \{ \$k = \[int\]\$r\.ProcessId; if \(\$ticks\.ContainsKey\(\$k\)\)/;
    expect(procs).toMatch(onlyAsked);
    expect(procs.replace('if ($ticks.ContainsKey($k)) { $got[$k]', 'if ($seen.ContainsKey($k)) { $got[$k]')).not.toMatch(onlyAsked);
    // A real answer is kept with no expiry.
    expect(procs).toMatch(/\$got\[\$k\] = \$true; \$cache\[\$k\] = @\{ n = \$seen\[\$k\]; t = \$ticks\[\$k\]; c = \$now \+ \$recheckTicks; x = 0;/);
  });

  it('starts no other program (RED: any process-starting cmdlet or executable)', () => {
    expect(PROCS_HELPER_WIN32_SCRIPT).not.toMatch(/Start-Process|Invoke-Expression|\biex\b|cmd(\.exe)? \/c|netstat|tasklist|wmic|\.exe['"]? /i);
    expect(Buffer.from(procsHelperWin32EncodedCommand(), 'base64').toString('utf16le')).toBe(PROCS_HELPER_WIN32_SCRIPT);
  });
});

describe.runIf(process.platform === 'win32')('Windows: the real reader', () => {
  it('the cache key carries the process\'s start time (RED: a key that ignores it is empty here)', () => {
    const def = PROCS_HELPER_WIN32_SCRIPT.slice(PROCS_HELPER_WIN32_SCRIPT.indexOf('function StartTicks'), PROCS_HELPER_WIN32_SCRIPT.indexOf('\n', PROCS_HELPER_WIN32_SCRIPT.indexOf('function StartTicks')));
    const ps = `${def}\n$p = Get-Process -Id $PID\nStartTicks $p\n[string]$p.StartTime.ToUniversalTime().Ticks`;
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
