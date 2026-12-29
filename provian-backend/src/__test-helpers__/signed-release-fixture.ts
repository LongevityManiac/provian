/**
 * Test fixtures for the signed first install: a throwaway Ed25519 release key, release envelopes
 * signed with it (or with another key), and the rig shims that serve them to an installer run
 * under a real shell. Tests swap the pinned production key in an installer's text for the
 * throwaway one; a run that keeps the pinned key is the control that refuses a test-signed release.
 */
import { generateKeyPairSync, sign, createHash, type KeyObject } from 'crypto';
import { stableStringify } from '../core/release/release-manifest-wire';
import { INSTALL_RELEASE_PUBLIC_KEY } from '../core/signed-release-install';

export interface ReleaseKey { publicKeyHex: string; privateKey: KeyObject }

export function newReleaseKey(): ReleaseKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string };
  return { publicKeyHex: Buffer.from(jwk.x, 'base64url').toString('hex'), privateKey };
}

export interface ReleaseManifestFixture {
  version: number;
  issued_at: string;
  bundle: { sha256: string; bytes: number; node_min?: string };
}

export function manifestFor(bundle: Buffer, version = 7): ReleaseManifestFixture {
  return {
    version,
    issued_at: '2026-11-30T00:00:00Z',
    bundle: { sha256: createHash('sha256').update(bundle).digest('hex'), bytes: bundle.length },
  };
}

/** The envelope the relay serves at /v1/catalog/release, signed over the canonical manifest bytes. */
export function signEnvelope(manifest: ReleaseManifestFixture, key: ReleaseKey): string {
  const signature = sign(null, Buffer.from(stableStringify(manifest), 'utf8'), key.privateKey).toString('hex');
  return JSON.stringify({ manifest, signature });
}

/** The installer text with the pinned production key replaced by a throwaway one. */
export function withReleaseKey(script: string, publicKeyHex: string): string {
  if (!script.includes(INSTALL_RELEASE_PUBLIC_KEY)) throw new Error('script does not carry the pinned release key');
  return script.split(INSTALL_RELEASE_PUBLIC_KEY).join(publicKeyHex);
}

/**
 * A curl stand-in: logs each call to $RIG_LOG, answers the code check with $RIG_CODE_STATUS,
 * the release manifest with $RIG_MANIFEST and the bundle with $RIG_BUNDLE (either missing = 22).
 */
export function shimCurl(codeCheckRoute: string): string {
  return `#!/bin/sh
printf '%s\\n' "$*" >> "$RIG_LOG"
serve() {
  if [ ! -f "$1" ]; then exit 22; fi
  shift
  while [ $# -gt 0 ]; do
    if [ "$1" = "-o" ]; then shift; cp "$SERVE_FROM" "$1"; fi
    shift
  done
  exit 0
}
case "$*" in
  *${codeCheckRoute}*)
    if [ -n "$RIG_EXPECTED_CODE" ]; then
      IFS= read -r header || exit 22
      [ "$header" = "x-provian-token: $RIG_EXPECTED_CODE" ] || exit 22
    fi
    if [ "$RIG_CODE_STATUS" = unreachable ]; then printf '000'; exit 7; fi
    case "$RIG_CODE_STATUS" in
      timeout-*) printf '%s' "\${RIG_CODE_STATUS#timeout-}"; exit 28 ;;
    esac
    printf '%s' "$RIG_CODE_STATUS"
    exit 0
    ;;
  */v1/catalog/release*)
    SERVE_FROM="\${RIG_MANIFEST:-/nonexistent}"
    serve "$SERVE_FROM" "$@"
    ;;
  *agent.js*)
    SERVE_FROM="$RIG_BUNDLE"
    serve "$SERVE_FROM" "$@"
    ;;
esac
exit 22
`;
}

/**
 * A node stand-in: the version and probe answers the Node prelude wants, the REAL node for the
 * release check, and a record of what the bundle was started with in $RIG_NODE_RAN.
 */
export function shimNode(nodeVersion: string): string {
  return `#!/bin/sh
case "$1" in
  -e) exit 0 ;;
  --version) echo ${nodeVersion}; exit 0 ;;
  *verify-release.cjs) exec "$RIG_REAL_NODE" "$@" ;;
esac
printf '%s %s %s\\n' "\${PROVIAN_CONNECTION_TOKEN:-\${PROVIAN_AGENT_DEVICE_TOKEN:-\${PROVIAN_SETUP_TOKEN:-}}}" "$PROVIAN_RELAY_URL" "$*" > "$RIG_NODE_RAN"
`;
}

/** sleep that returns at once, so the retry loop does not slow a test. */
export const SHIM_SLEEP = '#!/bin/sh\nexit 0\n';

/** Collapse the random suffix of the installer's private work directory, so two runs compare. */
export function normalizeWorkDir(text: string): string {
  return text.replace(/\.install\.[A-Za-z0-9]{6,}/g, '.install.<work>');
}
