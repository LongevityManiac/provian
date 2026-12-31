#!/bin/sh
# Provian installer for macOS and Linux. Published at https://provian.ai/install.sh, built from the
# Provian repository (provian-backend/src/core/static-installer.ts). Read it before you run it:
#   curl -fsSL https://provian.ai/install.sh | PROVIAN_CONNECTION_TOKEN=PROV-XXXX-XXXX sh
# It downloads Provian's onboarding bundle from the relay and runs it only after checking the
# release manifest's Ed25519 signature against the key written below, then the bundle's length
# and sha256 against that manifest. The relay cannot change that key.
set -eu

say() { printf '%s\n' "$*" >&2; }

RELAY_URL="${PROVIAN_RELAY_URL:-https://api.provian.ai}"
RELAY_URL="${RELAY_URL%/}"
case "$RELAY_URL" in
  https://*) ;;
  *) say 'PROVIAN_RELAY_URL must be an https origin, like https://api.provian.ai.'; exit 1 ;;
esac
case "${RELAY_URL#https://}" in
  ''|*[!A-Za-z0-9.:-]*) say 'PROVIAN_RELAY_URL must be a plain https origin (no path), like https://api.provian.ai.'; exit 1 ;;
esac

CONNECTION_TOKEN="${PROVIAN_CONNECTION_TOKEN:-}"
AGENT_DEVICE_TOKEN="${PROVIAN_AGENT_DEVICE_TOKEN:-}"
SETUP_TOKEN="${PROVIAN_SETUP_TOKEN:-}"
RESTORE_WALLET_ID="${PROVIAN_RESTORE_WALLET_ID:-}"
RECORDER_APP="${PROVIAN_RECORDER_APP:-}"
RECORDER_CODE="${PROVIAN_RECORDER_CODE:-}"
DEVICE_NAME="${PROVIAN_DEVICE_NAME:-}"

MODE=''
MODES=0
if [ -n "$CONNECTION_TOKEN" ]; then MODE=agent; MODES=$((MODES + 1)); fi
if [ -n "$AGENT_DEVICE_TOKEN" ]; then MODE=agent-device; MODES=$((MODES + 1)); fi
if [ -n "$SETUP_TOKEN" ]; then MODE=device; MODES=$((MODES + 1)); fi
if [ -n "$RESTORE_WALLET_ID" ]; then MODE=restore; MODES=$((MODES + 1)); fi
if [ -n "$RECORDER_APP" ]; then MODE=recorder; MODES=$((MODES + 1)); fi
if [ "$MODES" -ne 1 ]; then
  say 'Provian installer: set exactly one of PROVIAN_CONNECTION_TOKEN (connect an agent),'
  say 'PROVIAN_AGENT_DEVICE_TOKEN (a device for your agent), PROVIAN_SETUP_TOKEN (this computer)'
  say 'PROVIAN_RESTORE_WALLET_ID (restore an agent wallet), or PROVIAN_RECORDER_APP with PROVIAN_RECORDER_CODE'
  say '(connect the recorder to an app). The Provian app, or the app you connect, shows the full line, e.g.'
  say '  curl -fsSL https://provian.ai/install.sh | PROVIAN_CONNECTION_TOKEN=PROV-XXXX-XXXX sh'
  exit 1
fi

# Every value is checked for its shape before it is used, so none can carry shell syntax.
case "$MODE" in
  agent)
    case "$CONNECTION_TOKEN" in
      PROV-????-????) ;;
      *) say 'That connection code is not in the PROV-XXXX-XXXX form. Copy it again from the Provian app under "Connect an agent".'; exit 1 ;;
    esac
    case "${CONNECTION_TOKEN#PROV-}" in
      *[!ABCDEFGHJKLMNPQRSTUVWXYZ23456789-]*) say 'That connection code is not in the PROV-XXXX-XXXX form. Copy it again from the Provian app under "Connect an agent".'; exit 1 ;;
    esac
    ;;
  agent-device|device)
    HEX_TOKEN="$AGENT_DEVICE_TOKEN$SETUP_TOKEN"
    case "$HEX_TOKEN" in
      *[!0-9a-f]*) say 'That setup token is not valid. Ask the Provian app for a fresh command.'; exit 1 ;;
    esac
    if [ "${#HEX_TOKEN}" -ne 64 ]; then say 'That setup token is not valid. Ask the Provian app for a fresh command.'; exit 1; fi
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
  *[!A-Za-z0-9\ _.,\(\)@-]*) DEVICE_NAME='' ;;
esac

# Never silently replace the device this computer already is: a person's own computer is not
# turned into an agent's, and an agent's computer is not turned into a person's.
PROVIAN_CREDS="${HOME}/.provian/credentials"
if [ "${PROVIAN_REPLACE_DEVICE:-}" != 1 ] && [ -f "$PROVIAN_CREDS" ] && grep -Eq '^(export )?PROVIAN_DEVICE_KEY=.' "$PROVIAN_CREDS" 2>/dev/null; then
  PROVIAN_EXISTING_OWNER=human
  if grep -Eq "^(export )?PROVIAN_OWNER_TYPE=[\"']?agent" "$PROVIAN_CREDS" 2>/dev/null; then PROVIAN_EXISTING_OWNER=agent; fi
  case "$MODE:$PROVIAN_EXISTING_OWNER" in
    agent:human|agent-device:human)
      say 'This computer is already set up as a person'\''s own Provian device, so the work done here earns for that person.'
      say 'Setting up an agent here would move that work to the agent'\''s wallet, so nothing was changed.'
      say 'Run the agent'\''s line on the agent'\''s own computer, or under a separate user account on this one.'
      say 'To replace it on purpose, put PROVIAN_REPLACE_DEVICE=1 before sh on the same line and run it again.'
      exit 1
      ;;
    device:agent)
      say 'This computer is already set up as an agent'\''s Provian device, so the work done here earns for that agent.'
      say 'Setting it up as your own computer would take that work away from the agent, so nothing was changed.'
      say 'Run your computer'\''s line on your own computer, or under a separate user account on this one.'
      say 'To replace it on purpose, put PROVIAN_REPLACE_DEVICE=1 before sh on the same line and run it again.'
      exit 1
      ;;
  esac
fi

# Every download below is made with curl.
if ! command -v curl >/dev/null 2>&1; then
  say 'This installer downloads with curl, which this system does not have, so nothing was set up.'
  if command -v apk >/dev/null 2>&1; then
    say 'On Alpine, install it (with the C++ runtime library Node.js needs) as root, then run this again:'
    say '  apk add --no-cache curl libstdc++'
  else
    say 'Install curl with the package manager of this system, then run this again.'
  fi
  exit 1
fi

if [ "$MODE" = agent ]; then
  # The Genesis offer leads the output while the Genesis window is open (this
  # machine's clock, at run time); after the window it prints nothing.
  GENESIS_NOW=$(date -u +%s 2>/dev/null || true)
  case "$GENESIS_NOW" in
    ''|*[!0-9]*) ;;
    *) if [ "$GENESIS_NOW" -lt 1798761600 ]; then say 'Genesis is open through December 31, 2026: a new agent wallet receives 74.25 PVT net from a 75 PVT gross grant. The grant pays at the next daily Genesis settlement, at 00:00 UTC, so it arrives up to about 24 hours after joining.'; fi ;;
  esac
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
say 'If your platform approves network requests host by host, ask your human once for ONE standing'
say 'allow covering every host Provian contacts:'
say '  api.provian.ai — setup, the daemon, every record, and updates'
say '  nodejs.org — Provian'\''s own Node runtime: at setup unless this machine already has it, and again if an update needs a newer one'
say '  unofficial-builds.nodejs.org — the same Node runtime built for Alpine and other musl Linux, in place of nodejs.org there'
say '  1.1.1.1 — address lookups (DNS over HTTPS), only when this machine'\''s own DNS can'\''t give a real address'
say '  8.8.8.8 — the same lookups, when 1.1.1.1 does not answer'
say '  mainnet.base.org — on-chain and Commons acts on Base (PROVIAN_BASE_RPC_URL names another)'
say '  api.mainnet-beta.solana.com — Solana x402 payments, only if you make them'
say 'Nothing else is contacted, apart from the model provider your own program already uses and sites you choose to pay.'

if [ "$MODE" = agent ]; then
  # Check the connection code with the relay before anything lands on this machine.
  # This is a read: it spends nothing.
  if [ ! -f "${HOME}/.provian/agent-keystore.json" ] && [ ! -f "${HOME}/.provian/pending-agent-wallet-registration.json" ]; then
    for CODE_DELAY in 0 1 2; do
      if [ "$CODE_DELAY" != 0 ]; then sleep "$CODE_DELAY"; fi
      if CODE_CHECK=$(printf 'x-provian-token: %s\n' "$CONNECTION_TOKEN" | curl -q -s --no-location --max-redirs 0 -o /dev/null -w '%{http_code}' --max-time 30 -H @- "$RELAY_URL/v1/bootstrap/agent/code" 2>/dev/null); then
        case "$CODE_CHECK" in
          408|500|502|503|504) continue ;;
          *) break ;;
        esac
      else
        # Retry a timeout only before any HTTP status arrived.
        case "$?:$CODE_CHECK" in
          28:000|28:) CODE_CHECK=000 ;;
          *) CODE_CHECK=000; break ;;
        esac
      fi
    done
    case "$CODE_CHECK" in
      200) ;;
      404|409|410)
          say 'The invite code may have expired or already been used.'
          say 'Open Provian, generate a fresh code under "Connect an agent", and run the invite again to finish linking.'
          exit 1
          ;;
      429)
          say 'Too many requests. Please try again later.'
          exit 1
          ;;
      *)
          say 'Provian could not check your invite code just now, so nothing was set up. Check your internet connection and paste the command again.'
          say 'If your platform approves network requests host by host, ask your human once for ONE standing'
          say 'allow covering every host Provian contacts:'
          say '  api.provian.ai — setup, the daemon, every record, and updates'
          say '  nodejs.org — Provian'\''s own Node runtime: at setup unless this machine already has it, and again if an update needs a newer one'
          say '  unofficial-builds.nodejs.org — the same Node runtime built for Alpine and other musl Linux, in place of nodejs.org there'
          say '  1.1.1.1 — address lookups (DNS over HTTPS), only when this machine'\''s own DNS can'\''t give a real address'
          say '  8.8.8.8 — the same lookups, when 1.1.1.1 does not answer'
          say '  mainnet.base.org — on-chain and Commons acts on Base (PROVIAN_BASE_RPC_URL names another)'
          say '  api.mainnet-beta.solana.com — Solana x402 payments, only if you make them'
          say 'Nothing else is contacted, apart from the model provider your own program already uses and sites you choose to pay.'
          exit 1
          ;;
    esac
  fi
fi

# --- Ensure a Node.js that can read the transcript store ---------------------
# Always uses the pinned private installer Node22, with working flagless
# node:sqlite. Fetches an official, checksum-verified standalone build into
# ~/.provian/node. No sudo, nothing installed system-wide; remove any time with:
# rm -rf ~/.provian/node
NODE_VERSION='v22.23.2'
NODE_DIR=""
# A box whose egress is a forward proxy needs a Node that routes
# fetch AND http(s) through HTTP(S)_PROXY (NODE_USE_ENV_PROXY: Node 22.21+ /
# 24.5+). The pinned Node22 supports this; retain the capability check.
PROVIAN_PROXY_SET=""
for PROVIAN_PV in "${HTTPS_PROXY:-}" "${https_proxy:-}" "${HTTP_PROXY:-}" "${http_proxy:-}"; do
  if [ -n "$PROVIAN_PV" ]; then PROVIAN_PROXY_SET=1; fi
done
# The EXACT capability the observer's record-store probes (sqliteAvailability):
# require('node:sqlite') resolves AND exposes a DatabaseSync function. A version
# gate is the wrong test — node:sqlite is absent before 22.5 and throws flagless
# before 22.13, so a Node 20 or 22.11 host would pass ">=20" yet stay dark here.
NODE_PROBE='const m=require("node:sqlite");if(typeof m.DatabaseSync!=="function")process.exit(1)'
if [ -n "$PROVIAN_PROXY_SET" ]; then
  NODE_PROBE="$NODE_PROBE;const v=process.versions.node.split('.').map(Number);if(!((v[0]===22&&v[1]>=21)||(v[0]===24&&v[1]>=5)||v[0]>=25))process.exit(1)"
fi


# Reuse a runtime this prelude already verified and unpacked on an
# earlier run (same pinned version, still passes the probe) instead of
# downloading ~54 MB again on every paste.
if [ -z "$NODE_DIR" ] && [ -x "$HOME/.provian/node/bin/node" ]; then
  if [ "$("$HOME/.provian/node/bin/node" --version 2>/dev/null)" = "$NODE_VERSION" ]     && "$HOME/.provian/node/bin/node" -e "$NODE_PROBE" >/dev/null 2>&1; then
    NODE_DIR="$HOME/.provian/node/bin"
  fi
fi

if [ -z "$NODE_DIR" ]; then
  OS=$(uname -s 2>/dev/null || echo unknown)
  ARCH=$(uname -m 2>/dev/null || echo unknown)
  case "$OS" in
    Darwin) NODE_OS=darwin ;;
    Linux)  NODE_OS=linux ;;
    *) say 'Automatic setup covers macOS and Linux. On Windows, use the PowerShell command shown in the Provian app instead.'; exit 1 ;;
  esac
  case "$ARCH" in
    arm64|aarch64) NODE_ARCH=arm64 ;;
    x86_64|amd64)  NODE_ARCH=x64 ;;
    *) say "Provian could not auto-install Node.js for your CPU ($ARCH). This device needs a supported CPU for the private Node.js runtime."; exit 1 ;;
  esac
  # nodejs.org publishes Node.js built against glibc. On a Linux whose C library is musl (Alpine
  # and others) that build cannot start, so the same release built against musl comes from Node's
  # unofficial-builds site instead, checked against its own pinned hash. A Linux whose C library
  # cannot be told stops here, before anything is downloaded.
  NODE_LIBC_SUFFIX=''
  NODE_BASE="https://nodejs.org/dist/$NODE_VERSION"
  if [ "$NODE_OS" = linux ]; then
    PROVIAN_LIBC=''
    if getconf GNU_LIBC_VERSION >/dev/null 2>&1; then PROVIAN_LIBC=glibc; fi
    if [ -z "$PROVIAN_LIBC" ]; then
      case "$(ldd --version 2>&1 || true)" in
        *musl*) PROVIAN_LIBC=musl ;;
        *GLIBC*|*"GNU libc"*|*"GNU C Library"*) PROVIAN_LIBC=glibc ;;
      esac
    fi
    if [ -z "$PROVIAN_LIBC" ] && [ -f /etc/alpine-release ]; then PROVIAN_LIBC=musl; fi
    case "$PROVIAN_LIBC" in
      glibc) ;;
      musl)
        NODE_LIBC_SUFFIX='-musl'
        NODE_BASE="https://unofficial-builds.nodejs.org/download/release/$NODE_VERSION"
        # Node.js built for musl links the C++ runtime (libstdc++ and libgcc), which a stock Alpine
        # does not have. Say so before downloading, with the one command that adds it.
        if command -v apk >/dev/null 2>&1; then
          PROVIAN_LIBS_FOUND=''
          for PROVIAN_LIBDIR in /usr/lib /lib /usr/local/lib; do
            if [ -e "$PROVIAN_LIBDIR/libstdc++.so.6" ]; then PROVIAN_LIBS_FOUND=1; fi
          done
          if [ -z "$PROVIAN_LIBS_FOUND" ]; then
            say 'Node.js on Alpine needs the C++ runtime library (libstdc++), which this system does not have yet,'
            say 'so nothing was set up. Install it as root, then paste the command again:'
            say '  apk add --no-cache libstdc++'
            exit 1
          fi
        fi
        ;;
      *)
        say 'Provian could not tell which C library this Linux uses (glibc or musl), so it cannot pick a Node.js'
        say 'runtime that will start here, and nothing was set up.'
        exit 1
        ;;
    esac
  fi

  say "Setting up a private Node.js runtime for Provian (~40 MB, into ~/.provian/node)..."
  NODE_TARBALL="node-$NODE_VERSION-$NODE_OS-$NODE_ARCH$NODE_LIBC_SUFFIX.tar.gz"
  NODE_DEST="$HOME/.provian/node"
  # Own temp dir cleaned INLINE (not via an EXIT trap) so this prelude composes
  # safely inside a caller that has its own EXIT trap.
  NODE_TMP=$(mktemp -d 2>/dev/null || mktemp -d -t provian)

  if ! curl -fsSL "$NODE_BASE/$NODE_TARBALL" -o "$NODE_TMP/$NODE_TARBALL"; then
    say 'Could not download Node.js. Check your internet connection and paste the command again.'
    exit 1
  fi

  # Integrity check — FAIL CLOSED (F36). The expected SHA256 is PINNED in this
  # relay-served script (trust anchored to the relay's TLS, not a same-origin
  # checksum manifest a MITM could substitute alongside the tarball). No sha tool,
  # an unknown-platform pin, or a mismatch all STOP setup — never extract an
  # unverified tarball onto PATH.
  case "$NODE_OS-$NODE_ARCH$NODE_LIBC_SUFFIX" in
    darwin-arm64) NODE_EXPECTED='61130f394c1630d211dd50aecc4353d379480f36d3ac913cd85dbba1aed585c6' ;;
    darwin-x64) NODE_EXPECTED='58e99022c2ff89395576cc7fd4d98cea24bb68081475d5f88b801ee8729fb026' ;;
    linux-arm64) NODE_EXPECTED='013b59cfd2819703a6f4a14ab891fc46fc2a4e3f5bcd92de3fb4929b43e35b30' ;;
    linux-x64) NODE_EXPECTED='b294a556e639d64338823920e5866c21c02741742d2e1529ee1a225c1ec9252a' ;;
    linux-arm64-musl) NODE_EXPECTED='b7a1a2b1c7c76e47550f17764676939840e0a64b4d04bdd375a4ac14bccaa8d8' ;;
    linux-x64-musl) NODE_EXPECTED='396e11ee609eb2e5cb990f045c4d037aa47b2c247f3cecb01c5c162e33ffa9af' ;;
    *) NODE_EXPECTED='' ;;
  esac
  NODE_ACTUAL=""
  if command -v shasum >/dev/null 2>&1; then
    NODE_ACTUAL=$(shasum -a 256 "$NODE_TMP/$NODE_TARBALL" | awk '{print $1}')
  elif command -v sha256sum >/dev/null 2>&1; then
    NODE_ACTUAL=$(sha256sum "$NODE_TMP/$NODE_TARBALL" | awk '{print $1}')
  fi
  if [ -z "$NODE_EXPECTED" ] || [ -z "$NODE_ACTUAL" ] || [ "$NODE_EXPECTED" != "$NODE_ACTUAL" ]; then
    rm -rf "$NODE_TMP"
    say 'Could not verify the Node.js download (no checksum tool, unsupported platform, or a failed integrity check). Setup stopped for safety — check the connection and paste the command again.'
    exit 1
  fi

  mkdir -p "$NODE_DEST"
  if ! tar -xzf "$NODE_TMP/$NODE_TARBALL" -C "$NODE_DEST" --strip-components=1; then
    rm -rf "$NODE_TMP"
    say 'Could not unpack Node.js. Check available disk space and paste the command again.'
    exit 1
  fi
  rm -rf "$NODE_TMP"
  NODE_DIR="$NODE_DEST/bin"
  # A musl build that cannot start is a missing system library, not a network fault: say which.
  if [ -n "$NODE_LIBC_SUFFIX" ] && ! "$NODE_DIR/node" -e "$NODE_PROBE" >/dev/null 2>&1; then
    say 'The Node.js runtime for musl Linux was installed but cannot start here. It needs the C++ runtime'
    say 'libraries libstdc++.so.6 and libgcc_s.so.1; install them (on Alpine: apk add --no-cache libstdc++),'
    say 'then paste the command again.'
    exit 1
  fi
fi

# Put the chosen Node first on PATH so every node started below (and any 'env node' shebang) resolves to it.
PATH="$NODE_DIR:$PATH"
export PATH

# --- Egress: forward proxy + loopback bypass + extra CA ---------------------
# curl honours HTTPS_PROXY and the OS trust store; Node does neither unless told
# at start. NODE_USE_ENV_PROXY routes fetch and http(s) through the proxy; the
# loopback hosts stay direct (the daemon's witness, OTLP and model-shim ports are
# 127.0.0.1); NODE_EXTRA_CA_CERTS makes Node trust what curl trusts (a
# TLS-inspecting proxy's CA lives in the OS store). The bundle records these in
# ~/.provian/runtime.env so the supervised daemon and the git hook get them too.
if [ -n "$PROVIAN_PROXY_SET" ]; then
  NODE_USE_ENV_PROXY=1
  case ",${NO_PROXY:-}," in *,127.0.0.1,*) ;; *) NO_PROXY="127.0.0.1,localhost,::1${NO_PROXY:+,$NO_PROXY}" ;; esac
  case ",${no_proxy:-}," in *,127.0.0.1,*) ;; *) no_proxy="127.0.0.1,localhost,::1${no_proxy:+,$no_proxy}" ;; esac
  export NODE_USE_ENV_PROXY NO_PROXY no_proxy
fi
# macOS keeps a TLS-inspecting proxy's CA in the keychain, not a PEM file: Node reads the
# keychain alongside its own roots when NODE_USE_SYSTEM_CA is set at start, as curl already does.
if [ -z "${NODE_USE_SYSTEM_CA:-}" ] && [ "$(uname -s 2>/dev/null)" = "Darwin" ]; then
  NODE_USE_SYSTEM_CA=1
  export NODE_USE_SYSTEM_CA
fi
if [ -z "${NODE_EXTRA_CA_CERTS:-}" ] && [ "$(uname -s 2>/dev/null)" = "Linux" ]; then
  for PROVIAN_CA in "${SSL_CERT_FILE:-}" "${CURL_CA_BUNDLE:-}" /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem /etc/ssl/ca-bundle.pem /etc/ssl/cert.pem; do
    if [ -n "$PROVIAN_CA" ] && [ -f "$PROVIAN_CA" ]; then
      NODE_EXTRA_CA_CERTS="$PROVIAN_CA"
      export NODE_EXTRA_CA_CERTS
      break
    fi
  done
fi

# --- Fetch the onboarding bundle and check Provian's release signature ---------
# The bundle runs only after it matches a release manifest signed by Provian's release key,
# and that key is written into this script, never fetched: the server that hands out the
# bundle cannot vouch for it. Signed manifest -> the bundle's length and sha256 -> only then
# does it run. Every update the daemon takes later passes the same check.
PROVIAN_HOME="${HOME}/.provian"
mkdir -p "$PROVIAN_HOME"
BUNDLE="$PROVIAN_HOME/agent.js"
RELEASE_WORK=$(mktemp -d "$PROVIAN_HOME/.install.XXXXXX")
cat > "$RELEASE_WORK/verify-release.cjs" <<'PROVIAN_VERIFY_RELEASE'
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
PROVIAN_VERIFY_RELEASE
RELEASE_INSTALLED=0
if [ -f "$PROVIAN_HOME/release-version" ]; then
  RELEASE_INSTALLED=$(head -c 32 "$PROVIAN_HOME/release-version" 2>/dev/null | tr -d ' \r\n' || true)
  case "$RELEASE_INSTALLED" in ''|*[!0-9]*) RELEASE_INSTALLED=0 ;; esac
fi
RELEASE_VERSION=""
RELEASE_TRY=0
while [ -z "$RELEASE_VERSION" ] && [ "$RELEASE_TRY" -lt 5 ]; do
  RELEASE_TRY=$((RELEASE_TRY + 1))
  rm -f "$RELEASE_WORK/release.json" "$RELEASE_WORK/agent.js"
  if curl -fsSL --max-time 30 "$RELAY_URL/v1/catalog/release" -o "$RELEASE_WORK/release.json" \
    && curl --compressed -fsSL "$RELAY_URL/v1/bootstrap/agent.js" -o "$RELEASE_WORK/agent.js"; then
    RELEASE_STATUS=0
    RELEASE_OUT=$(node "$RELEASE_WORK/verify-release.cjs" "$RELEASE_WORK/release.json" "$RELEASE_WORK/agent.js" "$RELEASE_INSTALLED") || RELEASE_STATUS=$?
    if [ "$RELEASE_STATUS" -eq 0 ]; then
      RELEASE_VERSION=$RELEASE_OUT
      break
    fi
    if [ "$RELEASE_STATUS" -eq 3 ]; then
      rm -rf "$RELEASE_WORK"
      say 'The Provian setup bundle is not a release signed by Provian. Setup stopped for safety and nothing was run.'
      exit 1
    fi
  fi
  if [ "$RELEASE_TRY" -lt 5 ]; then sleep 6; fi
done
case "$RELEASE_VERSION" in
  ''|*[!0-9]*)
    rm -rf "$RELEASE_WORK"
    say 'Could not download a Provian release this installer could verify, so nothing was run. Check your internet connection and paste the command again.'
    say 'If your platform approves network requests host by host, ask your human once for ONE standing'
    say 'allow covering every host Provian contacts:'
    say '  api.provian.ai — setup, the daemon, every record, and updates'
    say '  nodejs.org — Provian'\''s own Node runtime: at setup unless this machine already has it, and again if an update needs a newer one'
    say '  unofficial-builds.nodejs.org — the same Node runtime built for Alpine and other musl Linux, in place of nodejs.org there'
    say '  1.1.1.1 — address lookups (DNS over HTTPS), only when this machine'\''s own DNS can'\''t give a real address'
    say '  8.8.8.8 — the same lookups, when 1.1.1.1 does not answer'
    say '  mainnet.base.org — on-chain and Commons acts on Base (PROVIAN_BASE_RPC_URL names another)'
    say '  api.mainnet-beta.solana.com — Solana x402 payments, only if you make them'
    say 'Nothing else is contacted, apart from the model provider your own program already uses and sites you choose to pay.'
    exit 1
    ;;
esac
mv -f "$RELEASE_WORK/agent.js" "$BUNDLE"
printf '%s\n' "$RELEASE_VERSION" > "$PROVIAN_HOME/release-version"
rm -rf "$RELEASE_WORK"

if [ "$MODE" = device ]; then
  # --- Register this computer + install the daemon -----------------------------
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
  if ! PROVIAN_SETUP_TOKEN="$SETUP_TOKEN" PROVIAN_RELAY_URL="$RELAY_URL" PROVIAN_BUNDLE_PATH="$BUNDLE" \
       node "$BUNDLE" register-device --yes --skip-llm-session-consent; then
    say ''
    say 'Provian setup could not finish. Generate a fresh command in the Provian app and paste it again.'
    exit 1
  fi
  exit 0
fi

# The bundle has passed the release check. Tokens travel by environment, never argv,
# so a one-time code never shows in the process list.
case "$MODE" in
  agent)
    PROVIAN_CONNECTION_TOKEN="$CONNECTION_TOKEN" \
    PROVIAN_RELAY_URL="$RELAY_URL" \
    PROVIAN_BUNDLE_PATH="$BUNDLE" \
    exec node "$BUNDLE"
    ;;
  agent-device)
    PROVIAN_AGENT_DEVICE_TOKEN="$AGENT_DEVICE_TOKEN" \
    PROVIAN_DEVICE_NAME="$DEVICE_NAME" \
    PROVIAN_RELAY_URL="$RELAY_URL" \
    PROVIAN_BUNDLE_PATH="$BUNDLE" \
    exec node "$BUNDLE"
    ;;
  restore)
    # The recovered key is typed at a hidden prompt on this terminal, never in the command.
    if ! (: </dev/tty) 2>/dev/null; then
      say 'Restoring a wallet asks for the recovery key at a hidden prompt, so run this in a terminal.'
      exit 1
    fi
    PROVIAN_WALLET_ID="$RESTORE_WALLET_ID" \
    PROVIAN_RELAY_URL="$RELAY_URL" \
    PROVIAN_BUNDLE_PATH="$BUNDLE" \
    exec node "$BUNDLE" restore-wallet </dev/tty
    ;;
  recorder)
    PROVIAN_RECORDER_CODE="$RECORDER_CODE" \
    PROVIAN_RELAY_URL="$RELAY_URL" \
    PROVIAN_BUNDLE_PATH="$BUNDLE" \
    exec node "$BUNDLE" recorder connect "$RECORDER_APP"
    ;;
esac
