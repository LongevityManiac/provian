/**
 * static-installer — the canonical Provian installer, as the two static files the website serves:
 *
 *   curl -fsSL https://provian.ai/install.sh | PROVIAN_CONNECTION_TOKEN=PROV-XXXX-XXXX sh
 *   $env:PROVIAN_CONNECTION_TOKEN='PROV-XXXX-XXXX'; irm https://provian.ai/install.ps1 | iex
 *
 * One file per OS covers every install line Provian hands out. Exactly one of these chooses
 * what it does:
 *   PROVIAN_CONNECTION_TOKEN    connect an agent (the onboarding bundle, after the code check)
 *   PROVIAN_AGENT_DEVICE_TOKEN  set this computer up as a device for an agent (the same bundle)
 *   PROVIAN_SETUP_TOKEN         set this computer up as the human's own device (the bundle's register-device)
 *   PROVIAN_RESTORE_WALLET_ID   restore an agent wallet here from the phone-recovered key
 *   PROVIAN_RECORDER_APP        connect this computer's recorder to an app, with the app's one-time
 *                               PROVIAN_RECORDER_CODE (no wallet and no Provian account)
 *
 * The files are built from this repository (scripts/build-static-installer.ts writes them into
 * provian-website/public/, and static-installer.test.ts refuses a committed copy that differs) and
 * served by the website, a separate service and service account from the relay. They carry the
 * release-signing key and the pinned Node checksums themselves, so a relay that serves other
 * bytes cannot change what a new install trusts: in every mode, the bundle runs only after its
 * signed manifest checks out against that key (core/signed-release-install), and no mode runs a
 * package resolved from a registry at install time. The relay is still where every
 * install registers, checks its code and downloads the bundle, and PROVIAN_RELAY_URL names
 * another relay (an https origin) for staging.
 *
 * Tokens travel in the environment, never the URL, never argv.
 */

import {
  agentCodeCheckPs,
  agentCodeCheckSh,
  egressAllowPs,
  egressAllowSh,
  genesisOfferPs,
  genesisOfferSh,
} from './agent-bootstrap-script';
import { nodeEnsurePs, nodeEnsureSh } from './bootstrap-node-ensure';
import { deviceRegisterPs, deviceRegisterSh } from './device-bootstrap-script';
import { PS_STOP, provianCommandOnPathPs, psInstallFrame } from './powershell-install-frame';
import {
  DEFAULT_INSTALL_RELAY_URL,
  INSTALL_PS1_URL,
  INSTALL_SH_URL,
  verifiedBundleFetchPs,
  verifiedBundleFetchSh,
} from './signed-release-install';

/** The variables that choose what the installer does. Exactly one must be set. */
export const INSTALL_MODE_VARIABLES = [
  'PROVIAN_CONNECTION_TOKEN',
  'PROVIAN_AGENT_DEVICE_TOKEN',
  'PROVIAN_SETUP_TOKEN',
  'PROVIAN_RESTORE_WALLET_ID',
  'PROVIAN_RECORDER_APP',
] as const;

/** What the installer prints when none (or more than one) is set. */
export const NO_MODE_LINES: readonly string[] = [
  'Provian installer: set exactly one of PROVIAN_CONNECTION_TOKEN (connect an agent),',
  'PROVIAN_AGENT_DEVICE_TOKEN (a device for your agent), PROVIAN_SETUP_TOKEN (this computer)',
  'PROVIAN_RESTORE_WALLET_ID (restore an agent wallet), or PROVIAN_RECORDER_APP with PROVIAN_RECORDER_CODE',
  '(connect the recorder to an app). The Provian app, or the app you connect, shows the full line, e.g.',
  `  curl -fsSL ${INSTALL_SH_URL} | PROVIAN_CONNECTION_TOKEN=PROV-XXXX-XXXX sh`,
];

// The egress allow names the default relay; a run against another relay still names its hosts.
const RELAY_HOST = new URL(DEFAULT_INSTALL_RELAY_URL).host;

const shQuote = (line: string): string => `'${line.replace(/'/g, `'\\''`)}'`;
const psQuote = (line: string): string => `'${line.replace(/'/g, "''")}'`;
const indent = (text: string, by: string): string => text.split('\n').map((l) => (l ? by + l : l)).join('\n');

/**
 * sh: every download here is made with curl, which a stock Alpine does not ship (it has only
 * BusyBox wget). Without curl the first download would fail as if the network were down, so stop
 * before anything is fetched and name the exact package. On Alpine (apk) that line also adds the
 * C++ runtime library the musl build of Node.js needs, so one command covers both.
 */
export function curlRequiredSh(): string {
  return `# Every download below is made with curl.
if ! command -v curl >/dev/null 2>&1; then
  say 'This installer downloads with curl, which this system does not have, so nothing was set up.'
  if command -v apk >/dev/null 2>&1; then
    say 'On Alpine, install it (with the C++ runtime library Node.js needs) as root, then run this again:'
    say '  apk add --no-cache curl libstdc++'
  else
    say 'Install curl with the package manager of this system, then run this again.'
  fi
  exit 1
fi`;
}

export function buildStaticInstallSh(): string {
  return `#!/bin/sh
# Provian installer for macOS and Linux. Published at ${INSTALL_SH_URL}, built from the
# Provian repository (provian-backend/src/core/static-installer.ts). Read it before you run it:
#   curl -fsSL ${INSTALL_SH_URL} | PROVIAN_CONNECTION_TOKEN=PROV-XXXX-XXXX sh
# It downloads Provian's onboarding bundle from the relay and runs it only after checking the
# release manifest's Ed25519 signature against the key written below, then the bundle's length
# and sha256 against that manifest. The relay cannot change that key.
set -eu

say() { printf '%s\\n' "$*" >&2; }

RELAY_URL="\${PROVIAN_RELAY_URL:-${DEFAULT_INSTALL_RELAY_URL}}"
RELAY_URL="\${RELAY_URL%/}"
case "$RELAY_URL" in
  https://*) ;;
  *) say 'PROVIAN_RELAY_URL must be an https origin, like ${DEFAULT_INSTALL_RELAY_URL}.'; exit 1 ;;
esac
case "\${RELAY_URL#https://}" in
  ''|*[!A-Za-z0-9.:-]*) say 'PROVIAN_RELAY_URL must be a plain https origin (no path), like ${DEFAULT_INSTALL_RELAY_URL}.'; exit 1 ;;
esac

CONNECTION_TOKEN="\${PROVIAN_CONNECTION_TOKEN:-}"
AGENT_DEVICE_TOKEN="\${PROVIAN_AGENT_DEVICE_TOKEN:-}"
SETUP_TOKEN="\${PROVIAN_SETUP_TOKEN:-}"
RESTORE_WALLET_ID="\${PROVIAN_RESTORE_WALLET_ID:-}"
RECORDER_APP="\${PROVIAN_RECORDER_APP:-}"
RECORDER_CODE="\${PROVIAN_RECORDER_CODE:-}"
DEVICE_NAME="\${PROVIAN_DEVICE_NAME:-}"

MODE=''
MODES=0
if [ -n "$CONNECTION_TOKEN" ]; then MODE=agent; MODES=$((MODES + 1)); fi
if [ -n "$AGENT_DEVICE_TOKEN" ]; then MODE=agent-device; MODES=$((MODES + 1)); fi
if [ -n "$SETUP_TOKEN" ]; then MODE=device; MODES=$((MODES + 1)); fi
if [ -n "$RESTORE_WALLET_ID" ]; then MODE=restore; MODES=$((MODES + 1)); fi
if [ -n "$RECORDER_APP" ]; then MODE=recorder; MODES=$((MODES + 1)); fi
if [ "$MODES" -ne 1 ]; then
${NO_MODE_LINES.map((l) => `  say ${shQuote(l)}`).join('\n')}
  exit 1
fi

# Every value is checked for its shape before it is used, so none can carry shell syntax.
case "$MODE" in
  agent)
    case "$CONNECTION_TOKEN" in
      PROV-????-????) ;;
      *) say 'That connection code is not in the PROV-XXXX-XXXX form. Copy it again from the Provian app under "Connect an agent".'; exit 1 ;;
    esac
    case "\${CONNECTION_TOKEN#PROV-}" in
      *[!ABCDEFGHJKLMNPQRSTUVWXYZ23456789-]*) say 'That connection code is not in the PROV-XXXX-XXXX form. Copy it again from the Provian app under "Connect an agent".'; exit 1 ;;
    esac
    ;;
  agent-device|device)
    HEX_TOKEN="$AGENT_DEVICE_TOKEN$SETUP_TOKEN"
    case "$HEX_TOKEN" in
      *[!0-9a-f]*) say 'That setup token is not valid. Ask the Provian app for a fresh command.'; exit 1 ;;
    esac
    if [ "\${#HEX_TOKEN}" -ne 64 ]; then say 'That setup token is not valid. Ask the Provian app for a fresh command.'; exit 1; fi
    ;;
  restore)
    case "$RESTORE_WALLET_ID" in
      *[!A-Za-z0-9_-]*) say 'That wallet id is not valid. Copy the restore command again from the Provian app.'; exit 1 ;;
    esac
    ;;
  recorder)
    case "$RECORDER_APP" in
      *[!A-Za-z0-9.-]*|.*|-*) say 'That app address is not valid. Copy the whole line again from the app.'; exit 1 ;;
    esac
    case "$RECORDER_CODE" in
      ''|*[!A-Za-z0-9-]*) say 'That connection code is not valid. Copy the whole line again from the app.'; exit 1 ;;
    esac
    ;;
esac
case "$DEVICE_NAME" in
  *[!A-Za-z0-9\\ _.,\\(\\)@-]*) DEVICE_NAME='' ;;
esac

# Never silently replace the device this computer already is: a person's own computer is not
# turned into an agent's, and an agent's computer is not turned into a person's.
${indent(deviceReplacementCheckSh(), '')}

${curlRequiredSh()}

if [ "$MODE" = agent ]; then
  # The Genesis offer leads the output while the Genesis window is open (this
  # machine's clock, at run time); after the window it prints nothing.
${indent(genesisOfferSh(), '  ')}
fi

case "$MODE" in
  agent) say 'Setting up Provian.' ;;
  agent-device) say 'Setting up this computer for your agent.' ;;
  device) say 'Setting up this computer with Provian.' ;;
  restore) say 'Restoring your agent wallet on this computer.' ;;
  recorder) say "Setting up the recorder on this computer for $RECORDER_APP." ;;
esac
# Provian's rule: on a platform that approves network requests one at a time,
# the human grants a STANDING allow once; nothing here works around it.
${egressAllowSh(RELAY_HOST)}

if [ "$MODE" = agent ]; then
  # Check the connection code with the relay before anything lands on this machine.
  # This is a read: it spends nothing.
${indent(agentCodeCheckSh(RELAY_HOST), '  ')}
fi

${nodeEnsureSh()}

${verifiedBundleFetchSh(egressAllowSh(RELAY_HOST))}

if [ "$MODE" = device ]; then
${indent(deviceRegisterSh(), '  ')}
  exit 0
fi

# The bundle has passed the release check. Tokens travel by environment, never argv,
# so a one-time code never shows in the process list.
case "$MODE" in
  agent)
    PROVIAN_CONNECTION_TOKEN="$CONNECTION_TOKEN" \\
    PROVIAN_RELAY_URL="$RELAY_URL" \\
    PROVIAN_BUNDLE_PATH="$BUNDLE" \\
    exec node "$BUNDLE"
    ;;
  agent-device)
    PROVIAN_AGENT_DEVICE_TOKEN="$AGENT_DEVICE_TOKEN" \\
    PROVIAN_DEVICE_NAME="$DEVICE_NAME" \\
    PROVIAN_RELAY_URL="$RELAY_URL" \\
    PROVIAN_BUNDLE_PATH="$BUNDLE" \\
    exec node "$BUNDLE"
    ;;
  restore)
    # The recovered key is typed at a hidden prompt on this terminal, never in the command.
    if ! (: </dev/tty) 2>/dev/null; then
      say 'Restoring a wallet asks for the recovery key at a hidden prompt, so run this in a terminal.'
      exit 1
    fi
    PROVIAN_WALLET_ID="$RESTORE_WALLET_ID" \\
    PROVIAN_RELAY_URL="$RELAY_URL" \\
    PROVIAN_BUNDLE_PATH="$BUNDLE" \\
    exec node "$BUNDLE" restore-wallet </dev/tty
    ;;
  recorder)
    PROVIAN_RECORDER_CODE="$RECORDER_CODE" \\
    PROVIAN_RELAY_URL="$RELAY_URL" \\
    PROVIAN_BUNDLE_PATH="$BUNDLE" \\
    exec node "$BUNDLE" recorder connect "$RECORDER_APP"
    ;;
esac
`;
}

export function buildStaticInstallPs(): string {
  return psInstallFrame(`# Provian installer for Windows (PowerShell). Published at ${INSTALL_PS1_URL}, built from the
# Provian repository (provian-backend/src/core/static-installer.ts). Read it before you run it:
#   $env:PROVIAN_CONNECTION_TOKEN='PROV-XXXX-XXXX'; irm ${INSTALL_PS1_URL} | iex
# It downloads Provian's onboarding bundle from the relay and runs it only after checking the
# release manifest's Ed25519 signature against the key written below, then the bundle's length
# and sha256 against that manifest. The relay cannot change that key.
# Everything runs inside one script block that never calls exit, so this window stays open.`, `$RelayUrl = if ($env:PROVIAN_RELAY_URL) { $env:PROVIAN_RELAY_URL.TrimEnd('/') } else { '${DEFAULT_INSTALL_RELAY_URL}' }
if ($RelayUrl -cnotmatch '^https://[A-Za-z0-9.:-]+$') {
  Say 'PROVIAN_RELAY_URL must be a plain https origin (no path), like ${DEFAULT_INSTALL_RELAY_URL}.'
  ${PS_STOP}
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
${NO_MODE_LINES.map((l) => `  Say ${psQuote(l.replace(`curl -fsSL ${INSTALL_SH_URL} | PROVIAN_CONNECTION_TOKEN=PROV-XXXX-XXXX sh`, `$env:PROVIAN_CONNECTION_TOKEN='PROV-XXXX-XXXX'; irm ${INSTALL_PS1_URL} | iex`))}`).join('\n')}
  ${PS_STOP}
}
$Mode = $modes[0]

# Every value is checked for its shape before it is used.
if ($Mode -eq 'agent' -and $ConnectionToken -cnotmatch '^PROV-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$') {
  Say 'That connection code is not in the PROV-XXXX-XXXX form. Copy it again from the Provian app under "Connect an agent".'
  ${PS_STOP}
}
if (($Mode -eq 'agent-device' -and $AgentDeviceToken -cnotmatch '^[0-9a-f]{64}$') -or ($Mode -eq 'device' -and $SetupToken -cnotmatch '^[0-9a-f]{64}$')) {
  Say 'That setup token is not valid. Ask the Provian app for a fresh command.'
  ${PS_STOP}
}
if ($Mode -eq 'restore' -and $RestoreWalletId -cnotmatch '^[A-Za-z0-9_-]+$') {
  Say 'That wallet id is not valid. Copy the restore command again from the Provian app.'
  ${PS_STOP}
}
if ($Mode -eq 'recorder' -and $RecorderApp -cnotmatch '^[A-Za-z0-9][A-Za-z0-9.-]*$') {
  Say 'That app address is not valid. Copy the whole line again from the app.'
  ${PS_STOP}
}
if ($Mode -eq 'recorder' -and $RecorderCode -cnotmatch '^[A-Za-z0-9-]+$') {
  Say 'That connection code is not valid. Copy the whole line again from the app.'
  ${PS_STOP}
}
if ($DeviceName -cnotmatch '^[A-Za-z0-9 _.,()@-]*$') { $DeviceName = '' }

# Never silently replace the device this computer already is: a person's own computer is not
# turned into an agent's, and an agent's computer is not turned into a person's.
${deviceReplacementCheckPs()}

if ($Mode -eq 'agent') {
  # The Genesis offer leads the output while the Genesis window is open; nothing after.
${indent(genesisOfferPs(), '  ')}
}

switch ($Mode) {
  'agent' { Say 'Setting up Provian.' }
  'agent-device' { Say 'Setting up this computer for your agent.' }
  'device' { Say 'Setting up this computer with Provian.' }
  'restore' { Say 'Restoring your agent wallet on this computer.' }
  'recorder' { Say "Setting up the recorder on this computer for $RecorderApp." }
}
${egressAllowPs(RELAY_HOST)}

if ($Mode -eq 'agent') {
  # Check the connection code with the relay before anything lands on this machine.
  # This is a read: it spends nothing.
${indent(agentCodeCheckPs(RELAY_HOST), '  ')}
}

${nodeEnsurePs()}

${verifiedBundleFetchPs(egressAllowPs(RELAY_HOST))}

${provianCommandOnPathPs()}

if ($Mode -eq 'device') {
${indent(deviceRegisterPs(), '  ')}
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
`);
}

/** Lines printed when an install would replace a device of a different owner (both installers). */
export const DEVICE_REPLACEMENT_LINES = {
  personToAgent: [
    "This computer is already set up as a person's own Provian device, so the work done here earns for that person.",
    "Setting up an agent here would move that work to the agent's wallet, so nothing was changed.",
    "Run the agent's line on the agent's own computer, or under a separate user account on this one.",
  ],
  agentToPerson: [
    "This computer is already set up as an agent's Provian device, so the work done here earns for that agent.",
    'Setting it up as your own computer would take that work away from the agent, so nothing was changed.',
    "Run your computer's line on your own computer, or under a separate user account on this one.",
  ],
} as const;

/**
 * sh: stop before anything is downloaded when ~/.provian/credentials names a device of the other
 * kind of owner (no PROVIAN_OWNER_TYPE line is a person's own device). PROVIAN_REPLACE_DEVICE=1 on
 * the line replaces it on purpose; the bundle makes the same check, and also refuses a different
 * agent's device once the relay names the agent. Expects `say` and MODE.
 */
export function deviceReplacementCheckSh(): string {
  return `PROVIAN_CREDS="\${HOME}/.provian/credentials"
if [ "\${PROVIAN_REPLACE_DEVICE:-}" != 1 ] && [ -f "$PROVIAN_CREDS" ] && grep -Eq '^(export )?PROVIAN_DEVICE_KEY=.' "$PROVIAN_CREDS" 2>/dev/null; then
  PROVIAN_EXISTING_OWNER=human
  if grep -Eq "^(export )?PROVIAN_OWNER_TYPE=[\\"']?agent" "$PROVIAN_CREDS" 2>/dev/null; then PROVIAN_EXISTING_OWNER=agent; fi
  case "$MODE:$PROVIAN_EXISTING_OWNER" in
    agent:human|agent-device:human)
${DEVICE_REPLACEMENT_LINES.personToAgent.map((l) => `      say ${shQuote(l)}`).join('\n')}
      say 'To replace it on purpose, put PROVIAN_REPLACE_DEVICE=1 before sh on the same line and run it again.'
      exit 1
      ;;
    device:agent)
${DEVICE_REPLACEMENT_LINES.agentToPerson.map((l) => `      say ${shQuote(l)}`).join('\n')}
      say 'To replace it on purpose, put PROVIAN_REPLACE_DEVICE=1 before sh on the same line and run it again.'
      exit 1
      ;;
  esac
fi`;
}

/** PowerShell twin of deviceReplacementCheckSh. Runs inside psInstallFrame; expects $Mode. */
export function deviceReplacementCheckPs(): string {
  return `$provianCreds = Join-Path (Join-Path $env:USERPROFILE '.provian') 'credentials'
if ($env:PROVIAN_REPLACE_DEVICE -ne '1' -and (Test-Path -LiteralPath $provianCreds)) {
  $credLines = @(Get-Content -LiteralPath $provianCreds -ErrorAction SilentlyContinue)
  if ($credLines | Where-Object { $_ -match '^(export )?PROVIAN_DEVICE_KEY=.' }) {
    $existingOwner = 'human'
    if ($credLines | Where-Object { $_ -match '^(export )?PROVIAN_OWNER_TYPE=["'']?agent' }) { $existingOwner = 'agent' }
    $refuse = @()
    if (($Mode -eq 'agent' -or $Mode -eq 'agent-device') -and $existingOwner -eq 'human') {
      $refuse = @(${DEVICE_REPLACEMENT_LINES.personToAgent.map(psQuote).join(', ')})
    }
    if ($Mode -eq 'device' -and $existingOwner -eq 'agent') {
      $refuse = @(${DEVICE_REPLACEMENT_LINES.agentToPerson.map(psQuote).join(', ')})
    }
    if ($refuse.Count -gt 0) {
      foreach ($line in $refuse) { Say $line }
      Say 'To replace it on purpose, run $env:PROVIAN_REPLACE_DEVICE=''1'' in this window, then paste the same line again.'
      ${PS_STOP}
    }
  }
}`;
}

/** The committed copies the website serves, by repository path. */
export const STATIC_INSTALLER_OUTPUTS: ReadonlyArray<{ repoPath: string; build: () => string }> = [
  { repoPath: 'provian-website/public/install.sh', build: buildStaticInstallSh },
  { repoPath: 'provian-website/public/install.ps1', build: buildStaticInstallPs },
];
