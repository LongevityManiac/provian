/**
 * device-bootstrap-script — the ONE line a human copies under "Connect a
 * computer" to turn a personal machine into a Provian desktop daemon.
 *
 * The parallel of core/agent-bootstrap-script, for the DEVICE path, in BOTH
 * POSIX sh (macOS / Linux) and PowerShell (Windows) so a Windows user is a
 * first-class day-one path, not a follow-up. The app (and the "email the
 * command" flow) shows one line per OS:
 *
 * macOS / Linux:
 * curl -fsSL https://provian.ai/install.sh | PROVIAN_SETUP_TOKEN=<hex> sh
 * Windows (PowerShell):
 * $env:PROVIAN_SETUP_TOKEN='<hex>'; irm https://provian.ai/install.ps1 | iex
 *
 * Those run the website's static installer (core/static-installer). The relay's own lines keep
 * working and serve the script below:
 * curl -sSL -H 'x-provian-token: <hex>' "https://api.provian.ai/v1/bootstrap/device" | sh
 * irm -Headers @{'x-provian-token'='<hex>';'x-provian-platform'='windows'} "https://api.provian.ai/v1/bootstrap/device" | iex
 *
 * Both relay lines hit GET /v1/bootstrap/device (item 9: GET is canonical — a body-less
 * POST with no Content-Length is refused 411 by Google Front End before it
 * reaches Cloud Run; POST with a header or a {"token" "…"} body is still served).
 * The token rides the x-provian-token HEADER — never the URL; the header dodges agent-shell quote
 * mangling, same tokens-out-of-the-URL rule setup-command.ts and bootstrap.ts
 * carry); the route returns the sh script by default and the PowerShell script
 * when platform:"windows" (header or body). Unlike the raw `curl …/v1/devices/register` line
 * it replaces — which dumped the relay's JSON response (credentials smashed into
 * one blob) and left the machine with NO git hook, NO observer, and creds the
 * user had to hand-save — each script:
 *
 * 1. ensures a Node that can read the transcript store (shared prelude
 * core/bootstrap-node-ensure: keeps the system Node only if it has a working
 * flagless node:sqlite, else an official checksum-verified download into
 * ~/.provian/node — no sudo, removable),
 * 2. fetches Provian's onboarding bundle and runs nothing from it until its
 * release manifest's Ed25519 signature checks out against the key written
 * into the script, and the bundle's length and sha256 match that manifest
 * (core/signed-release-install — the same check every other install mode and
 * every daemon update makes), and
 * 3. runs that verified bundle's `register-device` verb, which registers the
 * device, writes ~/.provian/credentials, installs the global git hook, and
 * starts the observer from the same verified bundle — one paste, no leftover
 * manual steps.
 *
 * No step runs a package resolved from a registry at install time: an
 * `npx @provian/agent-sdk@1.21.14` line would run whatever the registry serves
 * that minute, unsigned and with unpinned dependencies, which is exactly what
 * the signed release check exists to refuse.
 *
 * The one-time token travels into register-device by ENVIRONMENT
 * (PROVIAN_SETUP_TOKEN), never argv, so it never appears in the process list.
 *
 * Pure string builders (no shell, no fs) so they are unit-testable; the route
 * validates its inputs first, so a throw here is a server bug, not a
 * client-reachable path.
 */

import { nodeEnsureSh, nodeEnsurePs, BOOTSTRAP_NODE_VERSION } from './bootstrap-node-ensure';
import { staticInstallLines } from './agent-bootstrap-script';
import { verifiedBundleFetchPs, verifiedBundleFetchSh } from './signed-release-install';
import { PS_STOP, provianCommandOnPathPs, psInstallFrame } from './powershell-install-frame';

/** Path POST /v1/bootstrap/device serves the script. */
export const DEVICE_BOOTSTRAP_SCRIPT_ROUTE = '/v1/bootstrap/device';

// Re-exported for tests / callers that pin the runtime version.
export { BOOTSTRAP_NODE_VERSION };

/**
 * A device_registration / agent_device_registration setup token is
 * `crypto.randomBytes(32).toString('hex')` — exactly 64 lowercase hex chars
 * (see routes/setup.ts and server.ts email-command). Hex is inherently
 * shell-safe (no quote, $, backtick, or backslash), so a validated token
 * single-quotes cleanly into either script below.
 */
export function isValidDeviceSetupTokenFormat(token: unknown): token is string {
  return typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
}

/** A plain https origin (no path/query), matching the agent-bootstrap guard. */
function isPlainHttpsOrigin(url: string): boolean {
  return /^https:\/\/[A-Za-z0-9.\-:]+$/.test(url);
}

export interface DeviceBootstrapParams {
  /** The one-time 64-hex device setup token. Baked into the script/command. */
  token: string;
  /** The relay origin (no trailing slash), e.g. https://api.provian.ai. */
  relayUrl: string;
}

/** Validate + normalize the shared inputs, or throw (route validates first). */
function normalize(params: DeviceBootstrapParams, who: string): { token: string; relayUrl: string } {
  if (!isValidDeviceSetupTokenFormat(params.token)) {
    throw new Error(`${who}: invalid device setup token`);
  }
  const relayUrl = params.relayUrl.replace(/\/+$/, '');
  if (!isPlainHttpsOrigin(relayUrl)) {
    throw new Error(`${who}: relayUrl must be a plain https origin`);
  }
  return { token: params.token, relayUrl };
}

/**
 * The macOS / Linux copy-paste line: the website's static installer with the token in
 * PROVIAN_SETUP_TOKEN, never the URL.
 */
export function buildDeviceBootstrapCommand(params: DeviceBootstrapParams): string {
  const { token, relayUrl } = normalize(params, 'buildDeviceBootstrapCommand');
  return staticInstallLines([['PROVIAN_SETUP_TOKEN', token]], relayUrl).sh;
}

/** The Windows (PowerShell) copy-paste line for the same static installer. */
export function buildDeviceBootstrapCommandWindows(params: DeviceBootstrapParams): string {
  const { token, relayUrl } = normalize(params, 'buildDeviceBootstrapCommandWindows');
  return staticInstallLines([['PROVIAN_SETUP_TOKEN', token]], relayUrl).powershell;
}

/** The verb, and its flags, the verified bundle runs to set up this computer. */
export const DEVICE_REGISTER_ARGS = 'register-device --yes --skip-llm-session-consent';

/**
 * sh: register this computer and install the daemon from the verified bundle. Expects `say`,
 * SETUP_TOKEN and RELAY_URL, a Node on PATH (nodeEnsureSh), and $BUNDLE set only after the
 * release check passed (verifiedBundleFetchSh).
 */
export function deviceRegisterSh(): string {
  return `# --- Register this computer + install the daemon -----------------------------
# The bundle passed the release check above. Its register-device verb does the full
# setup: register device -> write ~/.provian/credentials -> install the global git
# hook -> start the observer from this same bundle. The one-time token travels by
# env (PROVIAN_SETUP_TOKEN), never argv, so it never enters the process list.
say 'Registering this computer with Provian...'
# --skip-llm-session-consent: this rail runs non-interactively (curl | sh has no
# TTY), so without it register-device fail-closes LLM session capture to OFF and
# the daemon witnesses only git — never AI sessions. The flag auto-accepts capture
# (consent is disclosed on the phone's "Connect a computer" screen before this
# command is ever shown) and still prints the macOS permission deep-links the
# foreground helper needs. One paste must enable 100% of intended capture.
if ! PROVIAN_SETUP_TOKEN="$SETUP_TOKEN" PROVIAN_RELAY_URL="$RELAY_URL" PROVIAN_BUNDLE_PATH="$BUNDLE" \\
     node "$BUNDLE" ${DEVICE_REGISTER_ARGS}; then
  say ''
  say 'Provian setup could not finish. Generate a fresh command in the Provian app and paste it again.'
  exit 1
fi`;
}

/**
 * PowerShell twin of deviceRegisterSh. Runs inside psInstallFrame. Expects `Say`, $SetupToken and $RelayUrl, and $bundle set
 * only after the release check passed (verifiedBundleFetchPs).
 */
export function deviceRegisterPs(): string {
  return `# --- Register this computer + install the daemon -----------------------------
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
& node $bundle ${DEVICE_REGISTER_ARGS}
if ($LASTEXITCODE -ne 0) {
  Say ''
  Say 'Provian setup could not finish. Generate a fresh command in the Provian app and paste it again.'
  ${PS_STOP}
}`;
}

/**
 * The POSIX-sh device bootstrap script (macOS / Linux). Throws on invalid input.
 */
export function buildDeviceBootstrapScript(params: DeviceBootstrapParams): string {
  const { token, relayUrl } = normalize(params, 'buildDeviceBootstrapScript');
  return `#!/bin/sh
# Provian desktop setup — registers this computer and starts witnessing your work.
# One paste: ensures Node.js, fetches Provian's onboarding bundle and runs it only after
# checking the release manifest's Ed25519 signature against the key written below, then the
# bundle's length and sha256 against that manifest; the verified bundle registers the device and
# installs the git hook and observer.
set -eu

RELAY_URL='${relayUrl}'
SETUP_TOKEN='${token}'

say() { printf '%s\\n' "$*" >&2; }

${nodeEnsureSh()}

${verifiedBundleFetchSh()}

${deviceRegisterSh()}
`;
}

/**
 * The PowerShell device bootstrap script (Windows). Throws on invalid input.
 */
export function buildDeviceBootstrapPowershell(params: DeviceBootstrapParams): string {
  const { token, relayUrl } = normalize(params, 'buildDeviceBootstrapPowershell');
  return psInstallFrame(`# Provian desktop setup — registers this computer and starts witnessing your work.
# One paste: ensures Node.js, fetches Provian's onboarding bundle and runs it only after
# checking the release manifest's Ed25519 signature against the key written below, then the
# bundle's length and sha256 against that manifest; the verified bundle registers the device and
# installs the git hook and observer.`, `$RelayUrl = '${relayUrl}'
$SetupToken = '${token}'

${nodeEnsurePs()}

${verifiedBundleFetchPs()}

${provianCommandOnPathPs()}

${deviceRegisterPs()}
`);
}
