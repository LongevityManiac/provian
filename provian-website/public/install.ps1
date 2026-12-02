# Provian installer for Windows (PowerShell). Published at https://provian.ai/install.ps1, built from the
# Provian repository (provian-backend/src/core/static-installer.ts). Read it before you run it:
#   $env:PROVIAN_CONNECTION_TOKEN='PROV-XXXX-XXXX'; irm https://provian.ai/install.ps1 | iex
# It downloads Provian's onboarding bundle from the relay and runs it only after checking the
# release manifest's Ed25519 signature against the key written below, then the bundle's length
# and sha256 against that manifest. The relay cannot change that key.
$ErrorActionPreference = 'Stop'

function Say($m) { [Console]::Error.WriteLine($m) }

$RelayUrl = if ($env:PROVIAN_RELAY_URL) { $env:PROVIAN_RELAY_URL.TrimEnd('/') } else { 'https://api.provian.ai' }
if ($RelayUrl -cnotmatch '^https://[A-Za-z0-9.:-]+$') {
  Say 'PROVIAN_RELAY_URL must be a plain https origin (no path), like https://api.provian.ai.'
  exit 1
}

$ConnectionToken = [string]$env:PROVIAN_CONNECTION_TOKEN
$AgentDeviceToken = [string]$env:PROVIAN_AGENT_DEVICE_TOKEN
$SetupToken = [string]$env:PROVIAN_SETUP_TOKEN
$RestoreWalletId = [string]$env:PROVIAN_RESTORE_WALLET_ID
$DeviceName = [string]$env:PROVIAN_DEVICE_NAME

$modes = @()
if ($ConnectionToken) { $modes += 'agent' }
if ($AgentDeviceToken) { $modes += 'agent-device' }
if ($SetupToken) { $modes += 'device' }
if ($RestoreWalletId) { $modes += 'restore' }
if ($modes.Count -ne 1) {
  Say 'Provian installer: set exactly one of PROVIAN_CONNECTION_TOKEN (connect an agent),'
  Say 'PROVIAN_AGENT_DEVICE_TOKEN (a device for your agent), PROVIAN_SETUP_TOKEN (this computer)'
  Say 'or PROVIAN_RESTORE_WALLET_ID (restore an agent wallet). The Provian app shows the full line, e.g.'
  Say '  $env:PROVIAN_CONNECTION_TOKEN=''PROV-XXXX-XXXX''; irm https://provian.ai/install.ps1 | iex'
  exit 1
}
$Mode = $modes[0]

# Every value is checked for its shape before it is used.
if ($Mode -eq 'agent' -and $ConnectionToken -cnotmatch '^PROV-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$') {
  Say 'That connection code is not in the PROV-XXXX-XXXX form. Copy it again from the Provian app under "Connect an agent".'
  exit 1
}
if (($Mode -eq 'agent-device' -and $AgentDeviceToken -cnotmatch '^[0-9a-f]{64}$') -or ($Mode -eq 'device' -and $SetupToken -cnotmatch '^[0-9a-f]{64}$')) {
  Say 'That setup token is not valid. Ask the Provian app for a fresh command.'
  exit 1
}
if ($Mode -eq 'restore' -and $RestoreWalletId -cnotmatch '^[A-Za-z0-9_-]+$') {
  Say 'That wallet id is not valid. Copy the restore command again from the Provian app.'
  exit 1
}
if ($DeviceName -cnotmatch '^[A-Za-z0-9 _.,()@-]*$') { $DeviceName = '' }

if ($Mode -eq 'agent') {
  # The Genesis offer leads the output while the Genesis window is open; nothing after.
  if ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() -lt 1798761600) { Say 'Genesis is open through December 31, 2026: a new agent wallet receives 74.25 PVT net from a 75 PVT gross grant. The grant pays at the next daily Genesis settlement, at 00:00 UTC, so it arrives up to about 24 hours after joining.' }
}

switch ($Mode) {
  'agent' { Say 'Setting up Provian.' }
  'agent-device' { Say 'Setting up this computer for your agent.' }
  'device' { Say 'Setting up this computer with Provian.' }
  'restore' { Say 'Restoring your agent wallet on this computer.' }
}
Say 'If your platform approves network requests host by host, ask your human once for ONE standing'
Say 'allow covering every host Provian contacts:'
Say '  api.provian.ai — setup, the daemon, every record, and updates'
Say '  nodejs.org — Provian''s own Node runtime: at setup unless this machine already has it, and again if an update needs a newer one'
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
        $codeCheck = [int](Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 -Headers @{ 'x-provian-token' = $ConnectionToken } -Uri "$RelayUrl/v1/bootstrap/agent/code").StatusCode
      } catch {
        $codeCheck = 0
        if ($_.Exception.Response) { $codeCheck = [int]$_.Exception.Response.StatusCode }
      }
      if (@(200, 404, 409, 410) -contains $codeCheck) { break }
      if ($attempt -lt 3) { Start-Sleep -Seconds $attempt }
    }
    if (@(404, 409, 410) -contains $codeCheck) {
      Say 'The invite code may have expired or already been used.'
      Say 'Open Provian, generate a fresh code under "Connect an agent", and run the invite again to finish linking.'
      exit 1
    }
    if ($codeCheck -eq 429) {
      Say 'Too many requests. Please try again later.'
      exit 1
    }
    if ($codeCheck -ne 200) {
      Say 'Provian could not check your invite code just now, so nothing was set up. Check your internet connection and paste the command again.'
      Say 'If your platform approves network requests host by host, ask your human once for ONE standing'
      Say 'allow covering every host Provian contacts:'
      Say '  api.provian.ai — setup, the daemon, every record, and updates'
      Say '  nodejs.org — Provian''s own Node runtime: at setup unless this machine already has it, and again if an update needs a newer one'
      Say '  1.1.1.1 — address lookups (DNS over HTTPS), only when this machine''s own DNS can''t give a real address'
      Say '  8.8.8.8 — the same lookups, when 1.1.1.1 does not answer'
      Say '  mainnet.base.org — on-chain and Commons acts on Base (PROVIAN_BASE_RPC_URL names another)'
      Say '  api.mainnet-beta.solana.com — Solana x402 payments, only if you make them'
      Say 'Nothing else is contacted, apart from the model provider your own program already uses and sites you choose to pay.'
      exit 1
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
if (Test-Path $privateNode) {
  try {
    & $privateNode -e 'const m=require("node:sqlite");if(typeof m.DatabaseSync!=="function")process.exit(1)' 2>$null
    if ($LASTEXITCODE -eq 0 -and (& $privateNode --version) -eq $NodeVersion) { $NodeDir = Split-Path $privateNode }
  } catch { $NodeDir = $null }
}

if (-not $NodeDir) {
  switch ($env:PROCESSOR_ARCHITECTURE) { 'ARM64' { $nodeArch = 'arm64' } default { $nodeArch = 'x64' } }
  Say "Setting up a private Node.js runtime for Provian (~30 MB, into ~\.provian\node)..."
  $nodeZip = "node-$NodeVersion-win-$nodeArch.zip"
  $nodeBase = "https://nodejs.org/dist/$NodeVersion"
  $nodeDest = Join-Path $HOME '.provian\node'
  $nodeTmp = Join-Path $env:TEMP ("provian-" + [guid]::NewGuid().ToString())
  New-Item -ItemType Directory -Force -Path $nodeTmp | Out-Null
  try {
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$nodeBase/$nodeZip" -OutFile (Join-Path $nodeTmp $nodeZip)
    } catch {
      Say 'Could not download Node.js. Check your internet connection and paste the command again.'
      exit 1
    }
    # Integrity check — FAIL CLOSED (F36). The expected SHA256 is PINNED in this
    # relay-served script (trust anchored to the relay's TLS, not a same-origin
    # checksum manifest). An unknown-platform pin or a mismatch STOPS setup.
    $nodeExpected = switch ("win-$nodeArch") {
      'win-arm64' { 'fec025a6da31757e3b6af84c5a1628e9d38442ca99a2161091d78f2fcfa35ef3' }
      'win-x64'   { '1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97' }
      default     { '' }
    }
    $nodeActual = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $nodeTmp $nodeZip)).Hash.ToLower()
    if (-not $nodeExpected -or ($nodeExpected.ToLower() -ne $nodeActual)) {
      Say 'Could not verify the Node.js download (unsupported platform or a failed integrity check). Setup stopped for safety — check the connection and paste the command again.'
      exit 1
    }
    New-Item -ItemType Directory -Force -Path $nodeDest | Out-Null
    Expand-Archive -Path (Join-Path $nodeTmp $nodeZip) -DestinationPath $nodeDest -Force
    $NodeDir = Join-Path $nodeDest "node-$NodeVersion-win-$nodeArch"
  } finally {
    Remove-Item -Recurse -Force -Path $nodeTmp -ErrorAction SilentlyContinue
  }
}

$env:PATH = "$NodeDir;$env:PATH"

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
  Remove-Item -Force -Path $releaseManifest, $releaseBundle -ErrorAction SilentlyContinue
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
      Remove-Item -Recurse -Force -Path $releaseWork -ErrorAction SilentlyContinue
      Say 'The Provian setup bundle is not a release signed by Provian. Setup stopped for safety and nothing was run.'
      exit 1
    }
  }
  if ($releaseTry -lt 5) { Start-Sleep -Seconds 6 }
}
if ($releaseVersion -notmatch '^[0-9]+$') {
  Remove-Item -Recurse -Force -Path $releaseWork -ErrorAction SilentlyContinue
  Say 'Could not download a Provian release this installer could verify, so nothing was run. Check your internet connection and paste the command again.'
  Say 'If your platform approves network requests host by host, ask your human once for ONE standing'
  Say 'allow covering every host Provian contacts:'
  Say '  api.provian.ai — setup, the daemon, every record, and updates'
  Say '  nodejs.org — Provian''s own Node runtime: at setup unless this machine already has it, and again if an update needs a newer one'
  Say '  1.1.1.1 — address lookups (DNS over HTTPS), only when this machine''s own DNS can''t give a real address'
  Say '  8.8.8.8 — the same lookups, when 1.1.1.1 does not answer'
  Say '  mainnet.base.org — on-chain and Commons acts on Base (PROVIAN_BASE_RPC_URL names another)'
  Say '  api.mainnet-beta.solana.com — Solana x402 payments, only if you make them'
  Say 'Nothing else is contacted, apart from the model provider your own program already uses and sites you choose to pay.'
  exit 1
}
Move-Item -Force -Path $releaseBundle -Destination $bundle
[System.IO.File]::WriteAllText($releaseVersionFile, $releaseVersion)
Remove-Item -Recurse -Force -Path $releaseWork -ErrorAction SilentlyContinue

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
    exit 1
  }
  exit 0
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
}
exit $LASTEXITCODE
