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
] as const;

/** What the installer prints when none (or more than one) is set. */
export const NO_MODE_LINES: readonly string[] = [
  'Provian installer: set exactly one of PROVIAN_CONNECTION_TOKEN (connect an agent),',
  'PROVIAN_AGENT_DEVICE_TOKEN (a device for your agent), PROVIAN_SETUP_TOKEN (this computer)',
  'or PROVIAN_RESTORE_WALLET_ID (restore an agent wallet). The Provian app shows the full line, e.g.',
  `  curl -fsSL ${INSTALL_SH_URL} | PROVIAN_CONNECTION_TOKEN=PROV-XXXX-XXXX sh`,
];

// The egress allow names the default relay; a run against another relay still names its hosts.
const RELAY_HOST = new URL(DEFAULT_INSTALL_RELAY_URL).host;

const shQuote = (line: string): string => `'${line.replace(/'/g, `'\\''`)}'`;
const psQuote = (line: string): string => `'${line.replace(/'/g, "''")}'`;
const indent = (text: string, by: string): string => text.split('\n').map((l) => (l ? by + l : l)).join('\n');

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
DEVICE_NAME="\${PROVIAN_DEVICE_NAME:-}"

MODE=''
MODES=0
if [ -n "$CONNECTION_TOKEN" ]; then MODE=agent; MODES=$((MODES + 1)); fi
if [ -n "$AGENT_DEVICE_TOKEN" ]; then MODE=agent-device; MODES=$((MODES + 1)); fi
if [ -n "$SETUP_TOKEN" ]; then MODE=device; MODES=$((MODES + 1)); fi
if [ -n "$RESTORE_WALLET_ID" ]; then MODE=restore; MODES=$((MODES + 1)); fi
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
esac
case "$DEVICE_NAME" in
  *[!A-Za-z0-9\\ _.,\\(\\)@-]*) DEVICE_NAME='' ;;
esac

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
esac
`;
}

export function buildStaticInstallPs(): string {
  return `# Provian installer for Windows (PowerShell). Published at ${INSTALL_PS1_URL}, built from the
# Provian repository (provian-backend/src/core/static-installer.ts). Read it before you run it:
#   $env:PROVIAN_CONNECTION_TOKEN='PROV-XXXX-XXXX'; irm ${INSTALL_PS1_URL} | iex
# It downloads Provian's onboarding bundle from the relay and runs it only after checking the
# release manifest's Ed25519 signature against the key written below, then the bundle's length
# and sha256 against that manifest. The relay cannot change that key.
$ErrorActionPreference = 'Stop'

function Say($m) { [Console]::Error.WriteLine($m) }

$RelayUrl = if ($env:PROVIAN_RELAY_URL) { $env:PROVIAN_RELAY_URL.TrimEnd('/') } else { '${DEFAULT_INSTALL_RELAY_URL}' }
if ($RelayUrl -cnotmatch '^https://[A-Za-z0-9.:-]+$') {
  Say 'PROVIAN_RELAY_URL must be a plain https origin (no path), like ${DEFAULT_INSTALL_RELAY_URL}.'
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
${NO_MODE_LINES.map((l) => `  Say ${psQuote(l.replace(`curl -fsSL ${INSTALL_SH_URL} | PROVIAN_CONNECTION_TOKEN=PROV-XXXX-XXXX sh`, `$env:PROVIAN_CONNECTION_TOKEN='PROV-XXXX-XXXX'; irm ${INSTALL_PS1_URL} | iex`))}`).join('\n')}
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
${indent(genesisOfferPs(), '  ')}
}

switch ($Mode) {
  'agent' { Say 'Setting up Provian.' }
  'agent-device' { Say 'Setting up this computer for your agent.' }
  'device' { Say 'Setting up this computer with Provian.' }
  'restore' { Say 'Restoring your agent wallet on this computer.' }
}
${egressAllowPs(RELAY_HOST)}

if ($Mode -eq 'agent') {
  # Check the connection code with the relay before anything lands on this machine.
  # This is a read: it spends nothing.
${indent(agentCodeCheckPs(RELAY_HOST), '  ')}
}

${nodeEnsurePs()}

${verifiedBundleFetchPs(egressAllowPs(RELAY_HOST))}

if ($Mode -eq 'device') {
${indent(deviceRegisterPs(), '  ')}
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
`;
}

/** The committed copies the website serves, by repository path. */
export const STATIC_INSTALLER_OUTPUTS: ReadonlyArray<{ repoPath: string; build: () => string }> = [
  { repoPath: 'provian-website/public/install.sh', build: buildStaticInstallSh },
  { repoPath: 'provian-website/public/install.ps1', build: buildStaticInstallPs },
];
