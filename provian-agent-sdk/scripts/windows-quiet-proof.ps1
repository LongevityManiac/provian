# Proof that the observer runs out of sight on Windows, run on a GitHub-hosted Windows runner
# (an interactive desktop session). It installs the observer's real scheduled task, then watches
# for 1) any visible window, 2) every program started on the machine, and 3) the observer's CPU,
# first with nothing happening and then while a simulated AI tool is busy.
#
# Two controls make a pass meaningful:
#   - a task built the old way (node.exe as the action) must show a window here, or this desktop
#     cannot show one and the run fails as inconclusive;
#   - that old-style task pointed at this build must be rewritten by the observer to the quiet form.
#
# Usage (from provian-agent-sdk, after `npm run build`):
#   pwsh -File scripts/windows-quiet-proof.ps1 -Out <dir> [-WarmupSec 120] [-IdleSec 240] [-BusySec 300]
param(
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$WarmupSec = 120,
  [int]$IdleSec = 240,
  [int]$BusySec = 300
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$Sdk = (Resolve-Path "$PSScriptRoot\..").Path
$Node = (Get-Command node).Source
$Entry = Join-Path $Sdk 'dist\scripts\start-observer.js'
$TaskName = 'ProvianObserver'
$Stop = Join-Path $Out 'stop'
Remove-Item -Force -ErrorAction SilentlyContinue $Stop

function Log([string]$m) { $line = "[$(Get-Date -Format o)] $m"; Write-Host $line; Add-Content -Path (Join-Path $Out 'proof.log') -Value $line }

# ---- watchers (each its own hidden process, so their cost never counts as the observer's) ----
$windowWatcher = @'
param($out, $stop)
Add-Type -TypeDefinition @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class W {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static void Watch(string file, string stop) {
    var seen = new HashSet<long>();
    bool first = true;
    while (!System.IO.File.Exists(stop)) {
      var now = new List<string>();
      EnumWindows((h, l) => {
        if (IsWindowVisible(h) && seen.Add(h.ToInt64())) {
          uint pid; GetWindowThreadProcessId(h, out pid);
          var c = new StringBuilder(256); GetClassName(h, c, 256);
          var t = new StringBuilder(256); GetWindowText(h, t, 256);
          string name = "?"; try { name = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch {}
          now.Add(DateTime.UtcNow.ToString("o") + "\t" + (first ? "baseline" : "new") + "\t" + pid + "\t" + name + "\t" + c + "\t" + t.ToString().Replace("\t", " "));
        }
        return true;
      }, IntPtr.Zero);
      if (now.Count > 0) System.IO.File.AppendAllLines(file, now);
      first = false;
      System.Threading.Thread.Sleep(25);
    }
  }
}
"@
[W]::Watch($out, $stop)
'@
$startWatcher = @'
param($out, $stop)
$ErrorActionPreference = 'Stop'
Register-CimIndicationEvent -ClassName Win32_ProcessStartTrace -SourceIdentifier pstart | Out-Null
while (-not (Test-Path $stop)) {
  $e = Wait-Event -SourceIdentifier pstart -Timeout 1
  if ($e) {
    $p = $e.SourceEventArgs.NewEvent
    Add-Content -Path $out -Value ("{0}`t{1}`t{2}`t{3}" -f (Get-Date).ToUniversalTime().ToString('o'), $p.ProcessID, $p.ParentProcessID, $p.ProcessName)
    Remove-Event -EventIdentifier $e.EventIdentifier
  }
}
'@
Set-Content -Path (Join-Path $Out 'window-watcher.ps1') -Value $windowWatcher
Set-Content -Path (Join-Path $Out 'start-watcher.ps1') -Value $startWatcher
$WindowsLog = Join-Path $Out 'windows.tsv'
$StartsLog = Join-Path $Out 'starts.tsv'
New-Item -ItemType File -Force $WindowsLog, $StartsLog | Out-Null
# The window watcher must look at the signed-in user's desktop, where a scheduled task's windows
# appear; the job itself runs on its own window station and sees none of them. So it runs as an
# interactive scheduled task, under a headless console host so it shows nothing itself.
$pwshExe = (Get-Command pwsh).Source
$conhostExe = Join-Path $env:SystemRoot 'System32\conhost.exe'
$watchArgs = "--headless `"$pwshExe`" -NoProfile -File `"$(Join-Path $Out 'window-watcher.ps1')`" `"$WindowsLog`" `"$Stop`""
$watchXml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><Hidden>true</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>
  <Actions Context="Author"><Exec><Command>$([System.Security.SecurityElement]::Escape($conhostExe))</Command><Arguments>$([System.Security.SecurityElement]::Escape($watchArgs))</Arguments></Exec></Actions>
</Task>
"@
$watchFile = Join-Path $Out 'watcher-task.xml'
[System.IO.File]::WriteAllText($watchFile, $watchXml, [System.Text.Encoding]::Unicode)
schtasks /Create /TN ProvianProofWindowWatcher /XML $watchFile /F | Out-Null
schtasks /Run /TN ProvianProofWindowWatcher | Out-Null
Start-Process pwsh -WindowStyle Hidden -ArgumentList @('-NoProfile', '-File', (Join-Path $Out 'start-watcher.ps1'), $StartsLog, $Stop)
Start-Sleep -Seconds 10
# Control: the watcher sees the user's desktop (its taskbar), or nothing it reports means anything.
$desktop = @(Get-Content $WindowsLog | Where-Object { $_ -match "`tbaseline`t" -and ($_ -match "`tShell_TrayWnd`t" -or $_ -match "`tProgman`t") })
Log "session: $([System.Diagnostics.Process]::GetCurrentProcess().SessionId) user: $env:USERNAME"
$summary0 = [ordered]@{ watcher_sees_desktop = ($desktop.Count -gt 0) }
if ($desktop.Count -eq 0) { Log 'INCONCLUSIVE: the window watcher cannot see the signed-in desktop (no taskbar)'; $summary0.verdict = 'inconclusive'; $summary0 | ConvertTo-Json | Set-Content (Join-Path $Out 'summary.json'); New-Item $Stop | Out-Null; exit 2 }

function NewWindowsSince([datetime]$since) {
  @(Get-Content $WindowsLog | Where-Object { $_ -match "`tnew`t" } | ForEach-Object {
    $f = $_ -split "`t"; [pscustomobject]@{ At = [datetime]::Parse($f[0]).ToUniversalTime(); Pid = [int]$f[2]; Name = $f[3]; Class = $f[4]; Title = $f[5] }
  } | Where-Object { $_.At -ge $since })
}
function StartsSince([datetime]$since) {
  @(Get-Content $StartsLog | ForEach-Object {
    $f = $_ -split "`t"; [pscustomobject]@{ At = [datetime]::Parse($f[0]).ToUniversalTime(); Pid = [int]$f[1]; Parent = [int]$f[2]; Name = $f[3] }
  } | Where-Object { $_.At -ge $since })
}
# A window from a console host or a program the observer could run.
$ConsoleNames = @('conhost', 'node', 'claude', 'powershell', 'pwsh', 'cmd', 'schtasks', 'netstat', 'OpenConsole', 'WindowsTerminal', 'git', 'tasklist', 'wmic')
function ConsoleWindows($list) { @($list | Where-Object { $ConsoleNames -contains $_.Name -or $_.Class -eq 'ConsoleWindowClass' -or $_.Class -eq 'CASCADIA_HOSTING_WINDOW_CLASS' }) }
# Any window the user could see from Provian: a console window, an error report, or any window of a
# process in the observer's tree (`$pids`: the tree plus everything started from it, however briefly).
function ProvianWindows($list, $pids) { @($list | Where-Object { $pids.Contains([int]$_.Pid) -or $_.Name -eq 'WerFault' -or $ConsoleNames -contains $_.Name -or $_.Class -eq 'ConsoleWindowClass' -or $_.Class -eq 'CASCADIA_HOSTING_WINDOW_CLASS' }) }

function RegisterTaskXml([string]$command, [string]$arguments, [string]$file = (Join-Path $Out 'loud-task.xml')) {
  $xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><Hidden>true</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>
  <Actions Context="Author"><Exec><Command>$([System.Security.SecurityElement]::Escape($command))</Command><Arguments>$([System.Security.SecurityElement]::Escape($arguments))</Arguments><WorkingDirectory>$HOME</WorkingDirectory></Exec></Actions>
</Task>
"@
  New-Item -ItemType Directory -Force -Path (Split-Path $file) | Out-Null
  [System.IO.File]::WriteAllText($file, $xml, [System.Text.Encoding]::Unicode)
  schtasks /Create /TN $TaskName /XML $file /F | Out-Null
}
function KillObservers {
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and ($_.CommandLine -like '*start-observer.js*' -or $_.CommandLine -like '*setTimeout(()=>{},*') } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

$summary = [ordered]@{ watcher_sees_desktop = $true }

# ---- fake device (a relay nobody answers) ----
$prov = Join-Path $HOME '.provian'
New-Item -ItemType Directory -Force -Path $prov | Out-Null
@(
  '# Provian device credentials',
  'PROVIAN_DEVICE_KEY=pk_proof_0000000000000000',
  'PROVIAN_DEVICE_SECRET=0000000000000000000000000000000000000000000000000000000000000000',
  'PROVIAN_RELAY_URL=http://127.0.0.1:9',
  'PROVIAN_DEVICE_ID=dev_proof_windows',
  'PROVIAN_DEVICE_REGISTRATION_ID=reg_proof_windows',
  'PROVIAN_DEVICE_NAME=proof-windows',
  'PROVIAN_OWNER_TYPE=human',
  'PROVIAN_SIGNING_METHOD=software'
) | Set-Content -Path (Join-Path $prov 'credentials')

# ---- control 1: an old-style task (node.exe as the action) shows a window on this desktop ----
$t = (Get-Date).ToUniversalTime()
RegisterTaskXml $Node '-e "setTimeout(()=>{},20000)"'
schtasks /Run /TN $TaskName | Out-Null
Start-Sleep -Seconds 12
$red = ConsoleWindows (NewWindowsSince $t)
$redStarts = @((StartsSince $t) | Where-Object { $_.Name -eq 'node.exe' })
KillObservers; schtasks /Delete /TN $TaskName /F | Out-Null
$summary.control_loud_task_windows = $red.Count
$summary.control_start_watcher_saw_node = $redStarts.Count
if ($redStarts.Count -eq 0) { Log 'INCONCLUSIVE: the start watcher recorded no start for the control task'; $summary.verdict = 'inconclusive'; $summary | ConvertTo-Json | Set-Content (Join-Path $Out 'summary.json'); New-Item $Stop | Out-Null; exit 2 }
Log "control: old-style task showed $($red.Count) console window(s): $(($red | ForEach-Object { "$($_.Name)/$($_.Class)" }) -join ', ')"
if ($red.Count -eq 0) { Log 'INCONCLUSIVE: this desktop showed no window for a task that opens one'; $summary.verdict = 'inconclusive'; $summary | ConvertTo-Json | Set-Content (Join-Path $Out 'summary.json'); New-Item $Stop | Out-Null; exit 2 }
Start-Sleep -Seconds 3

# ---- control 2: an existing old-style task for this observer is rewritten to the quiet form ----
$t = (Get-Date).ToUniversalTime()
# As an earlier release installed it: the definition saved at ~/.provian/observer-task.xml and registered from there.
RegisterTaskXml $Node "`"$Entry`" `"--if-not-running`"" (Join-Path $HOME '.provian\observer-task.xml')
schtasks /Run /TN $TaskName | Out-Null
$deadline = (Get-Date).AddSeconds(240)
do { Start-Sleep -Seconds 2; $xmlNow = (schtasks /Query /TN $TaskName /XML) -join "`n" } until ($xmlNow -match '--headless' -or (Get-Date) -gt $deadline)
$summary.upgrade_rewrote_task = [bool]($xmlNow -match '--headless')
$summary.upgrade_loud_windows_before_rewrite = (ConsoleWindows (NewWindowsSince $t)).Count
Log "upgrade: task rewritten to the quiet form: $($summary.upgrade_rewrote_task)"
Start-Sleep -Seconds 5
KillObservers; schtasks /Delete /TN $TaskName /F | Out-Null
Start-Sleep -Seconds 3

# ---- the real install ----
$installStart = (Get-Date).ToUniversalTime()
& $Node -e "const s=require('./dist/observer/service');const r=s.installService({entrypoint:{command:process.execPath,args:[require('path').resolve('dist/scripts/start-observer.js')]}});console.log(JSON.stringify(r))"
$taskXml = (schtasks /Query /TN $TaskName /XML) -join "`n"
$taskXml | Set-Content (Join-Path $Out 'installed-task.xml')
$summary.installed_task_headless = [bool]($taskXml -match 'conhost\.exe' -and $taskXml -match '--headless')

function ObserverNode { Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*start-observer.js*' } | Select-Object -First 1 }
function Descendants([int]$root) {
  $all = Get-CimInstance Win32_Process
  $ids = [System.Collections.Generic.HashSet[int]]::new(); [void]$ids.Add($root)
  do { $n = $ids.Count; foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId) -and $p.ProcessId -ne $p.ParentProcessId) { [void]$ids.Add([int]$p.ProcessId) } } } while ($ids.Count -ne $n)
  , $ids
}
# The tree plus every process started from it since `$since` (closed over the start log, so a
# program that ran for a moment still counts).
function WithStartedFrom($tree, [datetime]$since) {
  $ids = [System.Collections.Generic.HashSet[int]]::new()
  foreach ($i in $tree) { [void]$ids.Add([int]$i) }
  $starts = StartsSince $since
  do { $n = $ids.Count; foreach ($s in $starts) { if ($ids.Contains($s.Parent)) { [void]$ids.Add($s.Pid) } } } while ($ids.Count -ne $n)
  , $ids
}
function CpuOf($ids) { $s = 0.0; foreach ($id in $ids) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { $s += $p.TotalProcessorTime.TotalSeconds } }; $s }

Start-Sleep -Seconds $WarmupSec
$obs = ObserverNode
if (-not $obs) { Log 'FAIL: the observer is not running after the install'; Get-Content (Join-Path $prov 'observer.log') -ErrorAction SilentlyContinue | Select-Object -Last 60; $summary.verdict = 'fail'; $summary | ConvertTo-Json | Set-Content (Join-Path $Out 'summary.json'); New-Item $Stop | Out-Null; exit 1 }
$conhostHost = Get-CimInstance Win32_Process -Filter "ProcessId=$($obs.ParentProcessId)"
$root = if ($conhostHost -and $conhostHost.Name -eq 'conhost.exe') { [int]$conhostHost.ProcessId } else { [int]$obs.ProcessId }
$summary.observer_parent = if ($conhostHost) { $conhostHost.Name } else { '?' }
$summary.warmup_windows_console = (ConsoleWindows (NewWindowsSince $installStart)).Count
$rootTree = Descendants $root
$summary.warmup_observer_starts = @((StartsSince $installStart) | Where-Object { $rootTree.Contains($_.Pid) -or $_.Parent -eq $root }).Count
Log "observer node $($obs.ProcessId) under $($summary.observer_parent) $root"

function Phase([string]$name, [int]$seconds, [scriptblock]$during) {
  $tree0 = Descendants $root
  $c0 = CpuOf $tree0; $w0 = Get-Date
  $t0 = $w0.ToUniversalTime()
  if ($during) { & $during }
  Start-Sleep -Seconds $seconds
  $tree1 = Descendants $root
  $treeAll = [System.Collections.Generic.HashSet[int]]::new()
  foreach ($i in $tree0) { [void]$treeAll.Add([int]$i) }
  foreach ($i in $tree1) { [void]$treeAll.Add([int]$i) }
  $c1 = CpuOf $treeAll
  $wall = ((Get-Date) - $w0).TotalSeconds
  $starts = StartsSince $t0
  # Every program started with the observer's tree as parent (the tree at either end of the phase).
  $mine = @($starts | Where-Object { $treeAll.Contains($_.Parent) })
  $win = NewWindowsSince $t0
  $provianPids = WithStartedFrom $treeAll $t0
  $cores = [Environment]::ProcessorCount
  $r = [ordered]@{
    seconds = [math]::Round($wall, 1)
    observer_cpu_seconds = [math]::Round($c1 - $c0, 3)
    observer_cpu_percent_of_one_core = [math]::Round(100 * ($c1 - $c0) / $wall, 3)
    observer_cpu_percent_of_machine = [math]::Round(100 * ($c1 - $c0) / $wall / $cores, 4)
    observer_processes = $tree1.Count
    programs_started_by_observer = $mine.Count
    programs_started_by_observer_list = @($mine | ForEach-Object { $_.Name })
    console_windows = (ConsoleWindows $win).Count
    provian_windows = @(ProvianWindows $win $provianPids | ForEach-Object { "$($_.Name)/$($_.Class)/$($_.Title)" })
    all_starts = $starts.Count
    all_new_windows = @($win | ForEach-Object { "$($_.Name)/$($_.Class)/$($_.Title)" })
    minute_ticks_in_phase = [math]::Floor($wall / 60)
  }
  Log "$name : $($r | ConvertTo-Json -Compress)"
  $r
}

$summary.idle = Phase 'idle' $IdleSec $null

# A busy AI tool: a program named claude.exe writing tool-calling turns to its session files,
# running short commands and sending requests through the observer's model proxy.
$fakeDir = Join-Path $Out 'fake-claude'; New-Item -ItemType Directory -Force $fakeDir | Out-Null
Copy-Item $Node (Join-Path $fakeDir 'claude.exe')
$proj = Join-Path $HOME '.claude\projects\C--proof-busy'; New-Item -ItemType Directory -Force $proj | Out-Null
$busyJs = Join-Path $Out 'busy.cjs'
@'
const fs = require('fs'); const cp = require('child_process'); const http = require('http'); const crypto = require('crypto');
const [file, seconds] = [process.argv[2], Number(process.argv[3])];
const sid = crypto.randomUUID(); let n = 0;
const line = () => JSON.stringify({ type: 'assistant', sessionId: sid, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(),
  message: { id: 'msg_' + crypto.randomBytes(8).toString('hex'), type: 'message', role: 'assistant', model: 'claude-proof', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'toolu_' + crypto.randomBytes(8).toString('hex'), name: 'Bash', input: { command: 'dir' } }],
    usage: { input_tokens: 100, output_tokens: 20 } } }) + '\n';
const a = setInterval(() => { fs.appendFileSync(file, line()); n++; }, 200);
const b = setInterval(() => { for (let i = 0; i < 4; i++) cp.spawn('cmd.exe', ['/d', '/c', 'exit'], { stdio: 'ignore', windowsHide: true }); }, 200);
const c = setInterval(() => { const r = http.request({ host: '127.0.0.1', port: 4320, method: 'POST', path: '/anthropic/v1/messages', headers: { 'content-type': 'application/json' } }, (res) => res.resume()); r.on('error', () => {}); r.end('{}'); }, 2000);
setTimeout(() => { clearInterval(a); clearInterval(b); clearInterval(c); console.log('busy turns', n); }, seconds * 1000);
'@ | Set-Content $busyJs
$busy = $null
$summary.busy = Phase 'busy' $BusySec { $script:busy = Start-Process -PassThru -WindowStyle Hidden -FilePath (Join-Path $fakeDir 'claude.exe') -ArgumentList @("`"$busyJs`"", "`"$(Join-Path $proj 'proof.jsonl')`"", $BusySec) }
$summary.busy_tool_cpu_seconds = if ($busy) { [math]::Round((Get-Process -Id $busy.Id -ErrorAction SilentlyContinue).TotalProcessorTime.TotalSeconds, 2) } else { $null }
# Control: the start watcher saw the busy tool's commands (about 20 a second).
$summary.busy_tool_commands_seen = if ($busy) { @((StartsSince ($installStart)) | Where-Object { $_.Parent -eq $busy.Id }).Count } else { 0 }

# The every-minute check: the observer ends (as after a crash or a self-update), and the task's next
# minute tick starts it again. Nothing may show while it does.
$tickStart = (Get-Date).ToUniversalTime()
$before = (ObserverNode).ProcessId
foreach ($i in (Descendants $root)) { Stop-Process -Id $i -Force -ErrorAction SilentlyContinue }
$deadline = (Get-Date).AddSeconds(150)
do { Start-Sleep -Seconds 3; $again = ObserverNode } until (($again -and $again.ProcessId -ne $before) -or (Get-Date) -gt $deadline)
Start-Sleep -Seconds 20
$againHost = if ($again) { Get-CimInstance Win32_Process -Filter "ProcessId=$($again.ParentProcessId)" } else { $null }
$seed = @((StartsSince $tickStart) | Where-Object { $_.Name -in @('conhost.exe', 'node.exe') } | ForEach-Object { $_.Pid })
$tickPids = WithStartedFrom $seed $tickStart
$tickWin = NewWindowsSince $tickStart
$summary.tick_restart = [ordered]@{
  restarted = [bool]$again
  seconds = [math]::Round(((Get-Date).ToUniversalTime() - $tickStart).TotalSeconds, 1)
  under_headless_host = [bool]($againHost -and $againHost.Name -eq 'conhost.exe' -and $againHost.CommandLine -like '*--headless*')
  console_windows = (ConsoleWindows $tickWin).Count
  provian_windows = @(ProvianWindows $tickWin $tickPids | ForEach-Object { "$($_.Name)/$($_.Class)/$($_.Title)" })
}
Log "tick restart : $($summary.tick_restart | ConvertTo-Json -Compress)"

New-Item $Stop | Out-Null
Start-Sleep -Seconds 2
Copy-Item (Join-Path $prov 'observer.log') (Join-Path $Out 'observer.log') -ErrorAction SilentlyContinue
$summary.cores = [Environment]::ProcessorCount

$fail = @()
if (-not $summary.upgrade_rewrote_task) { $fail += 'old-style task not rewritten' }
if (-not $summary.installed_task_headless) { $fail += 'installed task is not headless' }
if ($summary.warmup_windows_console -gt 0) { $fail += 'console window at start' }
if ($summary.warmup_observer_starts -lt 1) { $fail += 'inconclusive: no start recorded for the observer itself' }
if ($summary.busy_tool_commands_seen -lt 100) { $fail += 'inconclusive: the start watcher missed the busy tool commands' }
if (-not $summary.tick_restart.restarted) { $fail += 'the minute tick did not restart the observer' }
if (-not $summary.tick_restart.under_headless_host) { $fail += 'the minute tick started the observer outside the headless host' }
if ($summary.tick_restart.console_windows -gt 0 -or $summary.tick_restart.provian_windows.Count -gt 0) { $fail += 'a window on the minute tick' }
foreach ($p in 'idle', 'busy') {
  if ($summary[$p].console_windows -gt 0 -or $summary[$p].provian_windows.Count -gt 0) { $fail += "window while $p" }
  if ($summary[$p].programs_started_by_observer -gt 0) { $fail += "observer started programs while $p" }
}
$summary.failures = $fail
$summary.verdict = if ($fail.Count -eq 0) { 'pass' } else { 'fail' }
$summary | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $Out 'summary.json')
Get-Content (Join-Path $Out 'summary.json')
schtasks /Delete /TN $TaskName /F | Out-Null
schtasks /Delete /TN ProvianProofWindowWatcher /F | Out-Null
KillObservers
if ($fail.Count -gt 0) { exit 1 }
