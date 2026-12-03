/**
 * The observer's one long-lived process-table reader on Windows: a Windows PowerShell 5.1 script,
 * started once, hidden, through `-EncodedCommand` (no file, no execution-policy prompt). It answers
 * the same two questions as the macOS helper, one line each on stdin, one JSON line each on stdout:
 *
 *   P <id>                   every process: pid, ppid, image name, executable path, command line, start time
 *   O <id> <client> <server> the pid owning the loopback TCP connection client port -> server port
 *
 * It starts no other program. Each process's command line is read from Win32_Process once and kept
 * by pid, image name and start time, so a pid reused by a new process is read again; every later
 * read lists the live processes through .NET alone. A process Win32_Process did not answer for (WMI
 * busy, a quota error) is listed without its command line and asked again after 30 seconds, never
 * kept that way. It exits when stdin closes.
 */
export const PROCS_HELPER_WIN32_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Web
$utf8 = New-Object System.Text.UTF8Encoding($false)
$out = [Console]::OpenStandardOutput()
$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
function Send([string]$s) { $b = $utf8.GetBytes($s + [char]10); $out.Write($b, 0, $b.Length); $out.Flush() }
function J($s) { if ($null -eq $s) { 'null' } else { '"' + [System.Web.HttpUtility]::JavaScriptStringEncode([string]$s) + '"' } }
$cache = @{}
$retryTicks = 30 * 10000000
function StartKey($p) { try { $t = $p.StartTime; if ($null -eq $t) { '' } else { [string]$t.ToUniversalTime().Ticks } } catch { '' } }
function StartSec($p) { try { $t = $p.StartTime; if ($null -eq $t) { 'null' } else { [string][long][Math]::Floor(($t.ToUniversalTime() - [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)).TotalSeconds) } } catch { 'null' } }
function Row($r, [string]$st) { '{"pid":' + [int]$r.ProcessId + ',"ppid":' + [int]$r.ParentProcessId + ',"name":' + (J $r.Name) + ',"exe":' + (J $r.ExecutablePath) + ',"cmd":' + (J $r.CommandLine) + ',"start":' + $st + '}' }
function Procs([string]$id) {
  $live = [System.Diagnostics.Process]::GetProcesses()
  if ($null -eq $live -or $live.Count -eq 0) { Send ('{"id":' + $id + ',"error":"unreadable"}'); return }
  $now = [DateTime]::UtcNow.Ticks
  $seen = @{}
  $keys = @{}
  $starts = @{}
  $miss = New-Object 'System.Collections.Generic.List[int]'
  foreach ($p in $live) {
    if ($p.Id -le 0) { continue }
    $seen[$p.Id] = $p.ProcessName
    $keys[$p.Id] = $p.ProcessName + '|' + (StartKey $p)
    $starts[$p.Id] = StartSec $p
    $c = $cache[$p.Id]
    if ($null -eq $c -or $c.k -ne $keys[$p.Id] -or ($c.x -gt 0 -and $now -ge $c.x)) { $miss.Add($p.Id) }
  }
  foreach ($k in @($cache.Keys)) { if (-not $seen.ContainsKey($k)) { $cache.Remove($k) } }
  if ($miss.Count -gt 0) {
    if ($miss.Count -gt 40) { $rows = Get-CimInstance -ClassName Win32_Process }
    else { $rows = Get-CimInstance -ClassName Win32_Process -Filter (($miss | ForEach-Object { 'ProcessId=' + $_ }) -join ' OR ') }
    $got = @{}
    foreach ($r in $rows) { $k = [int]$r.ProcessId; if ($seen.ContainsKey($k)) { $got[$k] = $true; $cache[$k] = @{ k = $keys[$k]; x = 0; j = (Row $r $starts[$k]) } } }
    foreach ($k in $miss) {
      if (-not $got.ContainsKey($k)) { $cache[$k] = @{ k = $keys[$k]; x = $now + $retryTicks; j = ('{"pid":' + $k + ',"ppid":null,"name":' + (J ($seen[$k] + '.exe')) + ',"exe":null,"cmd":null,"start":' + $starts[$k] + '}') } }
    }
  }
  $parts = foreach ($k in $seen.Keys) { $cache[$k].j }
  Send ('{"id":' + $id + ',"procs":[' + ($parts -join ',') + ']}')
}
function Owner([string]$id, [int]$client, [int]$server) {
  $c = Get-NetTCPConnection -State Established -LocalPort $client -RemotePort $server |
    Where-Object { $_.LocalAddress -like '127.*' -or $_.LocalAddress -eq '::1' -or $_.LocalAddress -like '::ffff:127.*' } |
    Select-Object -First 1
  if ($c) { Send ('{"id":' + $id + ',"pid":' + [int]$c.OwningProcess + '}') } else { Send ('{"id":' + $id + ',"pid":null}') }
}
while ($true) {
  $line = $in.ReadLine()
  if ($null -eq $line) { break }
  $f = $line.Trim().Split(' ')
  if ($f.Count -lt 2 -or $f[1] -notmatch '^\d{1,15}$') { continue }
  try {
    if ($f[0] -eq 'P') { Procs $f[1] }
    elseif ($f[0] -eq 'O' -and $f.Count -ge 4) { Owner $f[1] ([int]$f[2]) ([int]$f[3]) }
  } catch { Send ('{"id":' + $f[1] + ',"error":"failed"}') }
}
`;

/** The script as `powershell.exe -EncodedCommand` takes it: base64 of its UTF-16LE text. */
export function procsHelperWin32EncodedCommand(): string {
  return Buffer.from(PROCS_HELPER_WIN32_SCRIPT, 'utf16le').toString('base64');
}
