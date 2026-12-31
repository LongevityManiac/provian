# Provian installer for Windows (PowerShell). Published at https://provian.ai/install.ps1, built from the
# Provian repository (provian-backend/src/core/static-installer.ts). Read it before you run it:
#   $env:PROVIAN_CONNECTION_TOKEN='PROV-XXXX-XXXX'; irm https://provian.ai/install.ps1 | iex
# It downloads Provian's onboarding bundle from the relay and runs it only after checking the
# release manifest's Ed25519 signature against the key written below, then the bundle's length
# and sha256 against that manifest. The relay cannot change that key.
# Everything runs inside one script block that never calls exit, so this window stays open.
& {
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Say($m) { [Console]::Error.WriteLine($m) }
function Remove-ProvianPath($p) {
  foreach ($one in @($p)) {
    if (-not $one) { continue }
    try {
      if (Test-Path -LiteralPath $one) { Remove-Item -LiteralPath $one -Recurse -Force -ErrorAction Stop }
    } catch { }
  }
}
foreach ($tempVar in 'TEMP', 'TMP') {
  $tempPath = [Environment]::GetEnvironmentVariable($tempVar, 'Process')
  if ($tempPath) {
    try { [Environment]::SetEnvironmentVariable($tempVar, (Get-Item -LiteralPath $tempPath -ErrorAction Stop).FullName, 'Process') } catch { }
  }
}

$RelayUrl = if ($env:PROVIAN_RELAY_URL) { $env:PROVIAN_RELAY_URL.TrimEnd('/') } else { 'https://api.provian.ai' }
if ($RelayUrl -cnotmatch '^https://[A-Za-z0-9.:-]+$') {
  Say 'PROVIAN_RELAY_URL must be a plain https origin (no path), like https://api.provian.ai.'
  $global:LASTEXITCODE = 1; return
}

$ConnectionToken = [string]$env:PROVIAN_CONNECTION_TOKEN
$AgentDeviceToken = [string]$env:PROVIAN_AGENT_DEVICE_TOKEN
$SetupToken = [string]$env:PROVIAN_SETUP_TOKEN
$RestoreWalletId = [string]$env:PROVIAN_RESTORE_WALLET_ID
$RecorderApp = [string]$env:PROVIAN_RECORDER_APP
$RecorderCode = [string]$env:PROVIAN_RECORDER_CODE
$DeviceName = [string]$env:PROVIAN_DEVICE_NAME

$modes = @()
if ($ConnectionToken) { $modes += 'agent' }
if ($AgentDeviceToken) { $modes += 'agent-device' }
if ($SetupToken) { $modes += 'device' }
if ($RestoreWalletId) { $modes += 'restore' }
if ($RecorderApp) { $modes += 'recorder' }
if ($modes.Count -ne 1) {
  Say 'Provian installer: set exactly one of PROVIAN_CONNECTION_TOKEN (connect an agent),'
  Say 'PROVIAN_AGENT_DEVICE_TOKEN (a device for your agent), PROVIAN_SETUP_TOKEN (this computer)'
  Say 'PROVIAN_RESTORE_WALLET_ID (restore an agent wallet), or PROVIAN_RECORDER_APP with PROVIAN_RECORDER_CODE'
  Say '(connect the recorder to an app). The Provian app, or the app you connect, shows the full line, e.g.'
  Say '  $env:PROVIAN_CONNECTION_TOKEN=''PROV-XXXX-XXXX''; irm https://provian.ai/install.ps1 | iex'
  $global:LASTEXITCODE = 1; return
}
$Mode = $modes[0]

# Every value is checked for its shape before it is used.
if ($Mode -eq 'agent' -and $ConnectionToken -cnotmatch '^PROV-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$') {
  Say 'That connection code is not in the PROV-XXXX-XXXX form. Copy it again from the Provian app under "Connect an agent".'
  $global:LASTEXITCODE = 1; return
}
if (($Mode -eq 'agent-device' -and $AgentDeviceToken -cnotmatch '^[0-9a-f]{64}$') -or ($Mode -eq 'device' -and $SetupToken -cnotmatch '^[0-9a-f]{64}$')) {
  Say 'That setup token is not valid. Ask the Provian app for a fresh command.'
  $global:LASTEXITCODE = 1; return
}
if ($Mode -eq 'restore' -and $RestoreWalletId -cnotmatch '^[A-Za-z0-9_-]+$') {
  Say 'That wallet id is not valid. Copy the restore command again from the Provian app.'
  $global:LASTEXITCODE = 1; return
}
if ($Mode -eq 'recorder' -and $RecorderApp -cnotmatch '^[A-Za-z0-9][A-Za-z0-9.-]*$') {
  Say 'That app address is not valid. Copy the whole line again from the app.'
  $global:LASTEXITCODE = 1; return
}
if ($Mode -eq 'recorder' -and $RecorderCode -cnotmatch '^[A-Za-z0-9-]+$') {
  Say 'That connection code is not valid. Copy the whole line again from the app.'
  $global:LASTEXITCODE = 1; return
}
if ($DeviceName -cnotmatch '^[A-Za-z0-9 _.,()@-]*$') { $DeviceName = '' }

# Never silently replace the device this computer already is: a person's own computer is not
# turned into an agent's, and an agent's computer is not turned into a person's.
$provianCreds = Join-Path (Join-Path $env:USERPROFILE '.provian') 'credentials'
if ($env:PROVIAN_REPLACE_DEVICE -ne '1' -and (Test-Path -LiteralPath $provianCreds)) {
  $credLines = @(Get-Content -LiteralPath $provianCreds -ErrorAction SilentlyContinue)
  if ($credLines | Where-Object { $_ -match '^(export )?PROVIAN_DEVICE_KEY=.' }) {
    $existingOwner = 'human'
    if ($credLines | Where-Object { $_ -match '^(export )?PROVIAN_OWNER_TYPE=["'']?agent' }) { $existingOwner = 'agent' }
    $refuse = @()
    if (($Mode -eq 'agent' -or $Mode -eq 'agent-device') -and $existingOwner -eq 'human') {
      $refuse = @('This computer is already set up as a person''s own Provian device, so the work done here earns for that person.', 'Setting up an agent here would move that work to the agent''s wallet, so nothing was changed.', 'Run the agent''s line on the agent''s own computer, or under a separate user account on this one.')
    }
    if ($Mode -eq 'device' -and $existingOwner -eq 'agent') {
      $refuse = @('This computer is already set up as an agent''s Provian device, so the work done here earns for that agent.', 'Setting it up as your own computer would take that work away from the agent, so nothing was changed.', 'Run your computer''s line on your own computer, or under a separate user account on this one.')
    }
    if ($refuse.Count -gt 0) {
      foreach ($line in $refuse) { Say $line }
      Say 'To replace it on purpose, run $env:PROVIAN_REPLACE_DEVICE=''1'' in this window, then paste the same line again.'
      $global:LASTEXITCODE = 1; return
    }
  }
}

if ($Mode -eq 'agent') {
  # The Genesis offer leads the output while the Genesis window is open; nothing after.
  if ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() -lt 1798761600) { Say 'Genesis is open through December 31, 2026: a new agent wallet receives 74.25 PVT net from a 75 PVT gross grant. The grant pays at the next daily Genesis settlement, at 00:00 UTC, so it arrives up to about 24 hours after joining.' }
}

switch ($Mode) {
  'agent' { Say 'Setting up Provian.' }
  'agent-device' { Say 'Setting up this computer for your agent.' }
  'device' { Say 'Setting up this computer with Provian.' }
  'restore' { Say 'Restoring your agent wallet on this computer.' }
  'recorder' { Say "Setting up the recorder on this computer for $RecorderApp." }
}
Say 'If your platform approves network requests host by host, ask your human once for ONE standing'
Say 'allow covering every host Provian contacts:'
Say '  api.provian.ai — setup, the daemon, every record, and updates'
Say '  nodejs.org — Provian''s own Node runtime: at setup unless this machine already has it, and again if an update needs a newer one'
Say '  unofficial-builds.nodejs.org — the same Node runtime built for Alpine and other musl Linux, in place of nodejs.org there'
Say '  1.1.1.1 — address lookups (DNS over HTTPS), only when this machine''s own DNS can''t give a real address'
Say '  8.8.8.8 — the same lookups, when 1.1.1.1 does not answer'
Say '  mainnet.base.org — on-chain and Commons acts on Base (PROVIAN_BASE_RPC_URL names another)'
Say '  api.mainnet-beta.solana.com — Solana x402 payments, only if you make them'
Say 'Nothing else is contacted, apart from the model provider your own program already uses and sites you choose to pay.'

if ($Mode -eq 'agent') {
  # Check the connection code with the relay before anything lands on this machine.
  # This is a read: it spends nothing.
  if (-not ((Test-Path (Join-Path (Join-Path $env:USERPROFILE '.provian') 'agent-keystore.json')) -or (Test-Path (Join-Path (Join-Path $env:USERPROFILE '.provian') 'pending-agent-wallet-registration.json')))) {
    $codeCheck = 0
    foreach ($attempt in 1..3) {
      try {
        $codeCheck = [int](Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -ErrorAction Stop -TimeoutSec 30 -Headers @{ 'x-provian-token' = $ConnectionToken } -Uri "$RelayUrl/v1/bootstrap/agent/code").StatusCode
      } catch {
        $codeCheck = 0
        if ($_.Exception.Response) { $codeCheck = [int]$_.Exception.Response.StatusCode }
      }
      if ((@(200, 404, 409, 410) -contains $codeCheck) -or ($codeCheck -ge 300 -and $codeCheck -lt 400)) { break }
      if ($attempt -lt 3) { Start-Sleep -Seconds $attempt }
    }
    if (@(404, 409, 410) -contains $codeCheck) {
      Say 'The invite code may have expired or already been used.'
      Say 'Open Provian, generate a fresh code under "Connect an agent", and run the invite again to finish linking.'
      $global:LASTEXITCODE = 1; return
    }
    if ($codeCheck -eq 429) {
      Say 'Too many requests. Please try again later.'
      $global:LASTEXITCODE = 1; return
    }
    if ($codeCheck -ne 200) {
      Say 'Provian could not check your invite code just now, so nothing was set up. Check your internet connection and paste the command again.'
      Say 'If your platform approves network requests host by host, ask your human once for ONE standing'
      Say 'allow covering every host Provian contacts:'
      Say '  api.provian.ai — setup, the daemon, every record, and updates'
      Say '  nodejs.org — Provian''s own Node runtime: at setup unless this machine already has it, and again if an update needs a newer one'
      Say '  unofficial-builds.nodejs.org — the same Node runtime built for Alpine and other musl Linux, in place of nodejs.org there'
      Say '  1.1.1.1 — address lookups (DNS over HTTPS), only when this machine''s own DNS can''t give a real address'
      Say '  8.8.8.8 — the same lookups, when 1.1.1.1 does not answer'
      Say '  mainnet.base.org — on-chain and Commons acts on Base (PROVIAN_BASE_RPC_URL names another)'
      Say '  api.mainnet-beta.solana.com — Solana x402 payments, only if you make them'
      Say 'Nothing else is contacted, apart from the model provider your own program already uses and sites you choose to pay.'
      $global:LASTEXITCODE = 1; return
    }
  }
}

# --- Ensure a Node.js that can read the transcript store ---------------------
# Always uses the pinned private installer Node22, with working flagless
# node:sqlite. Fetches an official, checksum-verified standalone build into
# ~\.provian\node. Nothing installed machine-wide; remove any time with:
# Remove-Item -Recurse ~\.provian\node
$NodeVersion = 'v22.23.2'
$NodeDir = $null
switch ($env:PROCESSOR_ARCHITECTURE) { 'ARM64' { $nodeArch = 'arm64' } default { $nodeArch = 'x64' } }
$privateNode = Join-Path $HOME ".provian\node\node-$NodeVersion-win-$nodeArch\node.exe"
if (Test-Path -LiteralPath $privateNode) {
  try {
    & $privateNode -e 'const m=require("node:sqlite");if(typeof m.DatabaseSync!=="function")process.exit(1)' 2>$null
    if ($LASTEXITCODE -eq 0 -and (& $privateNode --version) -eq $NodeVersion) { $NodeDir = Split-Path $privateNode }
  } catch { $NodeDir = $null }
}

if (-not $NodeDir) {
  Say "Setting up a private Node.js runtime for Provian (~30 MB, into ~\.provian\node)..."
  $nodeZip = "node-$NodeVersion-win-$nodeArch.zip"
  $nodeBase = "https://nodejs.org/dist/$NodeVersion"
  $nodeHome = Join-Path $HOME '.provian'
  New-Item -ItemType Directory -Force -Path $nodeHome | Out-Null
  $nodeHome = (Get-Item -LiteralPath $nodeHome).FullName
  $nodeDest = Join-Path $nodeHome 'node'
  $nodeTmp = Join-Path $nodeHome ('.node-download.' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $nodeTmp | Out-Null
  $nodeReady = $false
  try {
    $nodeFetched = $true
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$nodeBase/$nodeZip" -OutFile (Join-Path $nodeTmp $nodeZip)
    } catch { $nodeFetched = $false }
    if (-not $nodeFetched) {
      Say 'Could not download Node.js. Check your internet connection and paste the command again.'
    } else {
      # Integrity check — FAIL CLOSED (F36). The expected SHA256 is PINNED in this
      # relay-served script (trust anchored to the relay's TLS, not a same-origin
      # checksum manifest). An unknown-platform pin or a mismatch STOPS setup.
      $nodeExpected = switch ("win-$nodeArch") {
        'win-arm64' { 'fec025a6da31757e3b6af84c5a1628e9d38442ca99a2161091d78f2fcfa35ef3' }
        'win-x64'   { '1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97' }
        default     { '' }
      }
      $nodeActual = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $nodeTmp $nodeZip)).Hash.ToLower()
      if (-not $nodeExpected -or ($nodeExpected.ToLower() -ne $nodeActual)) {
        Say 'Could not verify the Node.js download (unsupported platform or a failed integrity check). Setup stopped for safety — check the connection and paste the command again.'
      } else {
        New-Item -ItemType Directory -Force -Path $nodeDest | Out-Null
        Expand-Archive -LiteralPath (Join-Path $nodeTmp $nodeZip) -DestinationPath $nodeDest -Force
        $NodeDir = Join-Path $nodeDest "node-$NodeVersion-win-$nodeArch"
        $nodeReady = $true
      }
    }
  } finally {
    Remove-ProvianPath $nodeTmp
  }
  if (-not $nodeReady) { $global:LASTEXITCODE = 1; return }
}

$env:PATH = "$NodeDir;$env:PATH"
# A TLS-inspecting proxy's CA lives in the Windows certificate store; Node reads that store
# alongside its own roots only when told at start, as curl and PowerShell already do.
if (-not $env:NODE_USE_SYSTEM_CA) { $env:NODE_USE_SYSTEM_CA = '1' }

# --- Fetch the onboarding bundle and check Provian's release signature ---------
# The bundle runs only after it matches a release manifest signed by Provian's release key,
# and that key is written into this script, never fetched. Signed manifest -> the bundle's
# length and sha256 -> only then does it run. Every later update passes the same check.
$provianHome = Join-Path $env:USERPROFILE '.provian'
New-Item -ItemType Directory -Force -Path $provianHome | Out-Null
$bundle = Join-Path $provianHome 'agent.js'
$releaseWork = Join-Path $provianHome ('.install.' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $releaseWork | Out-Null
$releaseVerifier = Join-Path $releaseWork 'verify-release.cjs'
$releaseManifest = Join-Path $releaseWork 'release.json'
$releaseBundle = Join-Path $releaseWork 'agent.js'
$verifyReleaseJs = @'
'use strict';
// Provian release check: runs a bundle only when Provian's release key signed the manifest that names it.
var fs = require('fs');
var crypto = require('crypto');
var RELEASE_KEY = '2c7555655c152d8c328b1647a0b06d38a26dd32e48b91fb0e0354d563e7805ce';
var MAX_MANIFEST_BYTES = 16384;
var MAX_BUNDLE_BYTES = 16777216;
function stop(code, why) { process.stderr.write('Provian release check: ' + why + '\n'); process.exit(code); }
function refuse(why) { stop(3, why); }
function again(why) { stop(4, why); }
function canon(v) {
  if (v === null || typeof v !== 'object') { var s = JSON.stringify(v); return s === undefined ? 'null' : s; }
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).filter(function (k) { return v[k] !== undefined; }).sort()
    .map(function (k) { return JSON.stringify(k) + ':' + canon(v[k]); }).join(',') + '}';
}
function below(have, need) {
  var a = String(have).replace(/^v/, '').split('.'), b = String(need).split('.');
  for (var i = 0; i < 3; i += 1) {
    var x = parseInt(a[i] || '0', 10) || 0, y = parseInt(b[i] || '0', 10) || 0;
    if (x !== y) return x < y;
  }
  return false;
}
var args = process.argv.slice(2);
var raw;
try { raw = fs.readFileSync(args[0]); } catch (e) { again('the release manifest did not arrive'); }
if (raw.length > MAX_MANIFEST_BYTES) refuse('the release manifest is too large');
var envelope;
try { envelope = JSON.parse(raw.toString('utf8')); } catch (e) { again('the release manifest did not arrive whole'); }
if (!envelope || typeof envelope !== 'object' || typeof envelope.signature !== 'string'
  || !envelope.manifest || typeof envelope.manifest !== 'object' || Array.isArray(envelope.manifest)) {
  refuse('the release envelope is malformed');
}
if (!/^[0-9a-fA-F]{128}$/.test(envelope.signature)) refuse('the release signature is malformed');
var signed = false;
try {
  var key = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(RELEASE_KEY, 'hex')]),
    format: 'der', type: 'spki',
  });
  signed = crypto.verify(null, Buffer.from(canon(envelope.manifest), 'utf8'), key, Buffer.from(envelope.signature, 'hex'));
} catch (e) { signed = false; }
if (signed !== true) refuse('the release manifest is not signed by the Provian release key');
var m = envelope.manifest;
var b = m.bundle;
if (typeof m.version !== 'number' || !Number.isInteger(m.version) || m.version < 1
  || typeof m.issued_at !== 'string' || m.issued_at.length === 0 || m.issued_at.length > 64
  || !b || typeof b !== 'object' || typeof b.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(b.sha256)
  || typeof b.bytes !== 'number' || !Number.isInteger(b.bytes) || b.bytes < 1 || b.bytes > MAX_BUNDLE_BYTES
  || (b.node_min !== undefined && (typeof b.node_min !== 'string' || !/^\d{1,4}(\.\d{1,5}){0,2}$/.test(b.node_min)))) {
  refuse('the signed release manifest is malformed');
}
var installed = /^[0-9]{1,15}$/.test(String(args[2] || '')) ? parseInt(args[2], 10) : 0;
if (m.version < installed) refuse('release ' + m.version + ' is older than release ' + installed + ', which this machine already runs');
if (b.node_min !== undefined && below(process.versions.node, b.node_min)) refuse('this release needs Node ' + b.node_min);
var bytes;
try { bytes = fs.readFileSync(args[1]); } catch (e) { again('the bundle did not arrive'); }
if (bytes.length !== b.bytes) again('the bundle is not the one the signed release names (length)');
if (crypto.createHash('sha256').update(bytes).digest('hex') !== b.sha256) again('the bundle is not the one the signed release names (sha256)');
process.stdout.write(String(m.version));
process.exit(0);
'@
[System.IO.File]::WriteAllText($releaseVerifier, $verifyReleaseJs)
$releaseInstalled = '0'
$releaseVersionFile = Join-Path $provianHome 'release-version'
if (Test-Path $releaseVersionFile) {
  $releaseRaw = ([string](Get-Content -Raw -Path $releaseVersionFile)).Trim()
  if ($releaseRaw -match '^[0-9]{1,15}$') { $releaseInstalled = $releaseRaw }
}
$releaseVersion = ''
foreach ($releaseTry in 1..5) {
  Remove-ProvianPath @($releaseManifest, $releaseBundle)
  $releaseFetched = $true
  try {
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 -Uri "$RelayUrl/v1/catalog/release" -OutFile $releaseManifest
    Invoke-WebRequest -UseBasicParsing -Uri "$RelayUrl/v1/bootstrap/agent.js" -OutFile $releaseBundle
  } catch { $releaseFetched = $false }
  if ($releaseFetched) {
    $releaseOut = & node $releaseVerifier $releaseManifest $releaseBundle $releaseInstalled
    $releaseStatus = $LASTEXITCODE
    if ($releaseStatus -eq 0) { $releaseVersion = [string]$releaseOut; break }
    if ($releaseStatus -eq 3) {
      Remove-ProvianPath $releaseWork
      Say 'The Provian setup bundle is not a release signed by Provian. Setup stopped for safety and nothing was run.'
      $global:LASTEXITCODE = 1; return
    }
  }
  if ($releaseTry -lt 5) { Start-Sleep -Seconds 6 }
}
if ($releaseVersion -notmatch '^[0-9]+$') {
  Remove-ProvianPath $releaseWork
  Say 'Could not download a Provian release this installer could verify, so nothing was run. Check your internet connection and paste the command again.'
  Say 'If your platform approves network requests host by host, ask your human once for ONE standing'
  Say 'allow covering every host Provian contacts:'
  Say '  api.provian.ai — setup, the daemon, every record, and updates'
  Say '  nodejs.org — Provian''s own Node runtime: at setup unless this machine already has it, and again if an update needs a newer one'
  Say '  unofficial-builds.nodejs.org — the same Node runtime built for Alpine and other musl Linux, in place of nodejs.org there'
  Say '  1.1.1.1 — address lookups (DNS over HTTPS), only when this machine''s own DNS can''t give a real address'
  Say '  8.8.8.8 — the same lookups, when 1.1.1.1 does not answer'
  Say '  mainnet.base.org — on-chain and Commons acts on Base (PROVIAN_BASE_RPC_URL names another)'
  Say '  api.mainnet-beta.solana.com — Solana x402 payments, only if you make them'
  Say 'Nothing else is contacted, apart from the model provider your own program already uses and sites you choose to pay.'
  $global:LASTEXITCODE = 1; return
}
Move-Item -Force -Path $releaseBundle -Destination $bundle
[System.IO.File]::WriteAllText($releaseVersionFile, $releaseVersion)
Remove-ProvianPath $releaseWork

# The provian command: ~\.provian\bin\provian.cmd, on this user's PATH (no administrator rights).
$provianBin = Join-Path $provianHome 'bin'
New-Item -ItemType Directory -Force -Path $provianBin | Out-Null
try {
  $envKey = Get-Item -LiteralPath 'HKCU:\Environment'
  $userPath = [string]$envKey.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  $pathKind = 'ExpandString'
  if ($envKey.GetValueNames() -contains 'Path' -and $envKey.GetValueKind('Path') -eq 'String') { $pathKind = 'String' }
  $pathParts = @($userPath -split ';' | Where-Object { $_ })
  $onPath = @($pathParts | Where-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\') -ieq $provianBin.TrimEnd('\') })
  if ($onPath.Count -eq 0) {
    New-ItemProperty -Path 'HKCU:\Environment' -Name 'Path' -PropertyType $pathKind -Value ((@($pathParts) + $provianBin) -join ';') -Force | Out-Null
    # Removing a value that is not there still tells running programs the environment changed.
    [Environment]::SetEnvironmentVariable('PROVIAN_PATH_REFRESH', $null, 'User')
  }
} catch {
  Say "Could not add $provianBin to your PATH. Run Provian's commands as: & `"$provianBin\provian.cmd`" help"
}
if (-not (@($env:Path -split ';') -contains $provianBin)) { $env:Path = "$env:Path;$provianBin" }

if ($Mode -eq 'device') {
  # --- Register this computer + install the daemon -----------------------------
  # The bundle passed the release check above. Its register-device verb does the full
  # setup: register device -> write credentials -> install the git hook -> start the
  # observer from this same bundle. The one-time token travels by env, never argv.
  Say 'Registering this computer with Provian...'
  $env:PROVIAN_SETUP_TOKEN = $SetupToken
  $env:PROVIAN_RELAY_URL = $RelayUrl
  $env:PROVIAN_BUNDLE_PATH = $bundle
  # --skip-llm-session-consent: non-interactive rail (irm | iex has no TTY) would
  # otherwise fail-close LLM session capture to OFF. Consent is disclosed on the
  # phone before this command is shown; one paste must enable 100% of capture.
  & node $bundle register-device --yes --skip-llm-session-consent
  if ($LASTEXITCODE -ne 0) {
    Say ''
    Say 'Provian setup could not finish. Generate a fresh command in the Provian app and paste it again.'
    $global:LASTEXITCODE = 1; return
  }
  return
}

# The bundle has passed the release check. Tokens travel by environment, never argv.
$env:PROVIAN_RELAY_URL = $RelayUrl
$env:PROVIAN_BUNDLE_PATH = $bundle
switch ($Mode) {
  'agent' {
    $env:PROVIAN_CONNECTION_TOKEN = $ConnectionToken
    & node $bundle
  }
  'agent-device' {
    $env:PROVIAN_AGENT_DEVICE_TOKEN = $AgentDeviceToken
    $env:PROVIAN_DEVICE_NAME = $DeviceName
    & node $bundle
  }
  'restore' {
    # The recovered key is typed at a hidden prompt in this console, never in the command.
    $env:PROVIAN_WALLET_ID = $RestoreWalletId
    & node $bundle restore-wallet
  }
  'recorder' {
    $env:PROVIAN_RECORDER_CODE = $RecorderCode
    & node $bundle recorder connect $RecorderApp
  }
}
}
