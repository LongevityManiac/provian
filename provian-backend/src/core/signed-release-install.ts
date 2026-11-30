/**
 * signed-release-install — how an install decides the bundle it is about to run is Provian's.
 *
 * A running daemon only applies an update whose release manifest is signed by the Ed25519 key
 * compiled into it (provian-agent-sdk/src/observer/release-signature.ts), and only when the
 * bundle's length and sha256 equal what that signed manifest names. A first install makes the
 * SAME check, in the same order, before the bundle runs at all:
 *
 *   signed manifest (GET /v1/catalog/release) -> signature against the key written into the
 *   installer -> bundle length + sha256 against the manifest -> only then `node agent.js`.
 *
 * The key is written into the installer, never fetched at install time, so the relay that serves
 * the manifest and the bundle cannot vouch for them: a relay that hands out other bytes, or a
 * manifest signed by any other key, stops the install before anything runs. The canonical
 * installer is a static file built from this repository (scripts/build-static-installer.ts) and
 * served by the website (provian.ai/install.sh, provian.ai/install.ps1), a separate service from
 * the relay; the relay's own install routes serve a script built by the same code, carrying the
 * same key.
 *
 * Node runs the check: every installer already fetches a checksum-pinned Node before this step,
 * and Node's crypto verifies Ed25519 on every platform, where sh and PowerShell cannot.
 */

/** Where the relay serves the signed release envelope (`{ manifest, signature }`). */
export const RELEASE_MANIFEST_ROUTE = '/v1/catalog/release';

/**
 * The release-signing public key. MIRRORS RELEASE_PUBLIC_KEY in
 * provian-agent-sdk/src/observer/release-signature.ts (the key every daemon pins for updates);
 * static-installer.test.ts keeps the two equal.
 */
export const INSTALL_RELEASE_PUBLIC_KEY = '2c7555655c152d8c328b1647a0b06d38a26dd32e48b91fb0e0354d563e7805ce';

/** The website that serves the canonical installer: a separate service from the relay. */
export const INSTALL_SITE_ORIGIN = 'https://provian.ai';
export const INSTALL_SH_PATH = '/install.sh';
export const INSTALL_PS1_PATH = '/install.ps1';
export const INSTALL_SH_URL = `${INSTALL_SITE_ORIGIN}${INSTALL_SH_PATH}`;
export const INSTALL_PS1_URL = `${INSTALL_SITE_ORIGIN}${INSTALL_PS1_PATH}`;
/** The relay every installer talks to unless PROVIAN_RELAY_URL names another. */
export const DEFAULT_INSTALL_RELAY_URL = 'https://api.provian.ai';

/** The verifier's exit codes. 0 = verified (prints the release version). */
export const VERIFY_EXIT_REFUSED = 3;
/** The bundle or manifest did not arrive whole, or the bundle is not yet the one the manifest names. */
export const VERIFY_EXIT_RETRY = 4;

/** How many times an installer fetches the manifest + bundle pair before it gives up. */
export const RELEASE_FETCH_ATTEMPTS = 5;
/** Seconds between attempts: a deploy publishes the manifest and its bundle within a minute. */
export const RELEASE_FETCH_PAUSE_S = 6;

/** The line that ends the verifier's heredoc in the sh installer. */
const SH_HEREDOC_END = 'PROVIAN_VERIFY_RELEASE';

/**
 * The verifier, as a CommonJS program for the pinned Node. Usage:
 *   node verify-release.cjs <release.json> <agent.js> [installed-version]
 * Exit 0 and print the release version when the manifest is signed by the pinned key, well
 * formed, not older than the installed version, and names exactly these bundle bytes. Exit 3 when
 * the release is refused, 4 when the pair should be fetched again. Its canonical JSON is the SDK's
 * `canonicalJson` (sorted keys, no spaces), byte for byte.
 */
export function releaseVerifierJs(publicKeyHex: string = INSTALL_RELEASE_PUBLIC_KEY): string {
  if (!/^[0-9a-f]{64}$/.test(publicKeyHex)) throw new Error('releaseVerifierJs: the key must be 32 bytes of lowercase hex');
  return String.raw`'use strict';
// Provian release check: runs a bundle only when Provian's release key signed the manifest that names it.
var fs = require('fs');
var crypto = require('crypto');
var RELEASE_KEY = '${publicKeyHex}';
var MAX_MANIFEST_BYTES = 16384;
var MAX_BUNDLE_BYTES = 16777216;
function stop(code, why) { process.stderr.write('Provian release check: ' + why + '\n'); process.exit(code); }
function refuse(why) { stop(${VERIFY_EXIT_REFUSED}, why); }
function again(why) { stop(${VERIFY_EXIT_RETRY}, why); }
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
`;
}

/**
 * sh: fetch the manifest and the bundle into a private directory under ~/.provian, verify them,
 * and only then move the bundle to ~/.provian/agent.js (defined as $BUNDLE). Nothing runs from the
 * download until the check passes. Expects `say` and RELAY_URL; `onFetchFailure` is extra sh run
 * before the final exit when no verifiable release could be fetched.
 */
export function verifiedBundleFetchSh(onFetchFailure = ''): string {
  const verifier = releaseVerifierJs();
  if (verifier.split('\n').includes(SH_HEREDOC_END)) throw new Error('verifier text collides with its heredoc delimiter');
  return `# --- Fetch the onboarding bundle and check Provian's release signature ---------
# The bundle runs only after it matches a release manifest signed by Provian's release key,
# and that key is written into this script, never fetched: the server that hands out the
# bundle cannot vouch for it. Signed manifest -> the bundle's length and sha256 -> only then
# does it run. Every update the daemon takes later passes the same check.
PROVIAN_HOME="\${HOME}/.provian"
mkdir -p "$PROVIAN_HOME"
BUNDLE="$PROVIAN_HOME/agent.js"
RELEASE_WORK=$(mktemp -d "$PROVIAN_HOME/.install.XXXXXX")
cat > "$RELEASE_WORK/verify-release.cjs" <<'${SH_HEREDOC_END}'
${verifier}${SH_HEREDOC_END}
RELEASE_INSTALLED=0
if [ -f "$PROVIAN_HOME/release-version" ]; then
  RELEASE_INSTALLED=$(head -c 32 "$PROVIAN_HOME/release-version" 2>/dev/null | tr -d ' \\r\\n' || true)
  case "$RELEASE_INSTALLED" in ''|*[!0-9]*) RELEASE_INSTALLED=0 ;; esac
fi
RELEASE_VERSION=""
RELEASE_TRY=0
while [ -z "$RELEASE_VERSION" ] && [ "$RELEASE_TRY" -lt ${RELEASE_FETCH_ATTEMPTS} ]; do
  RELEASE_TRY=$((RELEASE_TRY + 1))
  rm -f "$RELEASE_WORK/release.json" "$RELEASE_WORK/agent.js"
  if curl -fsSL --max-time 30 "$RELAY_URL${RELEASE_MANIFEST_ROUTE}" -o "$RELEASE_WORK/release.json" \\
    && curl --compressed -fsSL "$RELAY_URL/v1/bootstrap/agent.js" -o "$RELEASE_WORK/agent.js"; then
    RELEASE_STATUS=0
    RELEASE_OUT=$(node "$RELEASE_WORK/verify-release.cjs" "$RELEASE_WORK/release.json" "$RELEASE_WORK/agent.js" "$RELEASE_INSTALLED") || RELEASE_STATUS=$?
    if [ "$RELEASE_STATUS" -eq 0 ]; then
      RELEASE_VERSION=$RELEASE_OUT
      break
    fi
    if [ "$RELEASE_STATUS" -eq ${VERIFY_EXIT_REFUSED} ]; then
      rm -rf "$RELEASE_WORK"
      say 'The Provian setup bundle is not a release signed by Provian. Setup stopped for safety and nothing was run.'
      exit 1
    fi
  fi
  if [ "$RELEASE_TRY" -lt ${RELEASE_FETCH_ATTEMPTS} ]; then sleep ${RELEASE_FETCH_PAUSE_S}; fi
done
case "$RELEASE_VERSION" in
  ''|*[!0-9]*)
    rm -rf "$RELEASE_WORK"
    say 'Could not download a Provian release this installer could verify, so nothing was run. Check your internet connection and paste the command again.'
${onFetchFailure.split('\n').filter(Boolean).map((l) => `    ${l}`).join('\n')}
    exit 1
    ;;
esac
mv -f "$RELEASE_WORK/agent.js" "$BUNDLE"
printf '%s\\n' "$RELEASE_VERSION" > "$PROVIAN_HOME/release-version"
rm -rf "$RELEASE_WORK"`;
}

/**
 * PowerShell twin of verifiedBundleFetchSh. Expects `Say` and $RelayUrl; defines $bundle.
 */
export function verifiedBundleFetchPs(onFetchFailure = ''): string {
  const verifier = releaseVerifierJs();
  if (/^'@/m.test(verifier)) throw new Error('verifier text collides with its here-string terminator');
  return `# --- Fetch the onboarding bundle and check Provian's release signature ---------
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
${verifier}'@
[System.IO.File]::WriteAllText($releaseVerifier, $verifyReleaseJs)
$releaseInstalled = '0'
$releaseVersionFile = Join-Path $provianHome 'release-version'
if (Test-Path $releaseVersionFile) {
  $releaseRaw = ([string](Get-Content -Raw -Path $releaseVersionFile)).Trim()
  if ($releaseRaw -match '^[0-9]{1,15}$') { $releaseInstalled = $releaseRaw }
}
$releaseVersion = ''
foreach ($releaseTry in 1..${RELEASE_FETCH_ATTEMPTS}) {
  Remove-Item -Force -Path $releaseManifest, $releaseBundle -ErrorAction SilentlyContinue
  $releaseFetched = $true
  try {
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 -Uri "$RelayUrl${RELEASE_MANIFEST_ROUTE}" -OutFile $releaseManifest
    Invoke-WebRequest -UseBasicParsing -Uri "$RelayUrl/v1/bootstrap/agent.js" -OutFile $releaseBundle
  } catch { $releaseFetched = $false }
  if ($releaseFetched) {
    $releaseOut = & node $releaseVerifier $releaseManifest $releaseBundle $releaseInstalled
    $releaseStatus = $LASTEXITCODE
    if ($releaseStatus -eq 0) { $releaseVersion = [string]$releaseOut; break }
    if ($releaseStatus -eq ${VERIFY_EXIT_REFUSED}) {
      Remove-Item -Recurse -Force -Path $releaseWork -ErrorAction SilentlyContinue
      Say 'The Provian setup bundle is not a release signed by Provian. Setup stopped for safety and nothing was run.'
      exit 1
    }
  }
  if ($releaseTry -lt ${RELEASE_FETCH_ATTEMPTS}) { Start-Sleep -Seconds ${RELEASE_FETCH_PAUSE_S} }
}
if ($releaseVersion -notmatch '^[0-9]+$') {
  Remove-Item -Recurse -Force -Path $releaseWork -ErrorAction SilentlyContinue
  Say 'Could not download a Provian release this installer could verify, so nothing was run. Check your internet connection and paste the command again.'
${onFetchFailure.split('\n').filter(Boolean).map((l) => `  ${l}`).join('\n')}
  exit 1
}
Move-Item -Force -Path $releaseBundle -Destination $bundle
[System.IO.File]::WriteAllText($releaseVersionFile, $releaseVersion)
Remove-Item -Recurse -Force -Path $releaseWork -ErrorAction SilentlyContinue`;
}
