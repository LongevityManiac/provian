/**
 * The observer's one long-lived process-table reader on Windows: a Windows PowerShell 5.1 script,
 * started once, hidden, through `-EncodedCommand` (no file, no execution-policy prompt). It answers
 * the same two questions as the macOS helper, one line each on stdin, one JSON line each on stdout:
 *
 *   P <id>                   every process: pid, ppid, image name, executable path, command line, start time
 *   O <id> <client> <server> the pid owning the loopback TCP connection client port -> server port
 *
 * It starts no other program. Each process's command line and start time are read once and kept
 * by pid and image name; the start time is checked again every 30 seconds, so a pid reused by a
 * new process is read again (reading every process's start time on every pass was the costly
 * part, most of all for processes Windows will not open); every later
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
$recheckTicks = 30 * 10000000
function StartTicks($p) { try { $t = $p.StartTime; if ($null -eq $t) { '' } else { [string]$t.ToUniversalTime().Ticks } } catch { '' } }
function SecOf([string]$ticks) { if ($ticks -eq '') { 'null' } else { [string][long][Math]::Floor(([long]$ticks - 621355968000000000) / 10000000) } }
function Row($r, [string]$st) { '{"pid":' + [int]$r.ProcessId + ',"ppid":' + [int]$r.ParentProcessId + ',"name":' + (J $r.Name) + ',"exe":' + (J $r.ExecutablePath) + ',"cmd":' + (J $r.CommandLine) + ',"start":' + $st + '}' }
function Procs([string]$id) {
  $live = [System.Diagnostics.Process]::GetProcesses()
  if ($null -eq $live -or $live.Count -eq 0) { Send ('{"id":' + $id + ',"error":"unreadable"}'); return }
  $now = [DateTime]::UtcNow.Ticks
  $seen = @{}
  $ticks = @{}
  $miss = New-Object 'System.Collections.Generic.List[int]'
  foreach ($p in $live) {
    if ($p.Id -le 0) { continue }
    $seen[$p.Id] = $p.ProcessName
    $c = $cache[$p.Id]
    if ($null -eq $c -or $c.n -ne $p.ProcessName) { $ticks[$p.Id] = StartTicks $p; $miss.Add($p.Id); continue }
    if ($now -ge $c.c) {
      $t = StartTicks $p
      if ($t -ne $c.t) { $ticks[$p.Id] = $t; $miss.Add($p.Id); continue }
      $c.c = $now + $recheckTicks
    }
    if ($c.x -gt 0 -and $now -ge $c.x) { $ticks[$p.Id] = $c.t; $miss.Add($p.Id) }
  }
  foreach ($k in @($cache.Keys)) { if (-not $seen.ContainsKey($k)) { $cache.Remove($k) } }
  if ($miss.Count -gt 0) {
    if ($miss.Count -gt 40) { $rows = Get-CimInstance -ClassName Win32_Process }
    else { $rows = Get-CimInstance -ClassName Win32_Process -Filter (($miss | ForEach-Object { 'ProcessId=' + $_ }) -join ' OR ') }
    $got = @{}
    foreach ($r in $rows) { $k = [int]$r.ProcessId; if ($ticks.ContainsKey($k)) { $got[$k] = $true; $cache[$k] = @{ n = $seen[$k]; t = $ticks[$k]; c = $now + $recheckTicks; x = 0; j = (Row $r (SecOf $ticks[$k])) } } }
    foreach ($k in $miss) {
      if (-not $got.ContainsKey($k)) { $cache[$k] = @{ n = $seen[$k]; t = $ticks[$k]; c = $now + $recheckTicks; x = $now + $retryTicks; j = ('{"pid":' + $k + ',"ppid":null,"name":' + (J ($seen[$k] + '.exe')) + ',"exe":null,"cmd":null,"start":' + (SecOf $ticks[$k]) + '}') } }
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
