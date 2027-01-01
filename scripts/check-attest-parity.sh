#!/usr/bin/env bash
#
# check-attest-parity.sh — the hardware report verifiers anyone can run (`@provian/agent-sdk/attest`)
# are the relay's own: each file below is ONE file, kept byte-identical in the SDK and the relay. The
# relay's image installs only its own packages, so it carries a copy instead of importing the SDK.
# `apple-app-attest-assertion.ts`, which `types.ts` names, is each package's own.
#
# Exit codes: 0 = identical, 1 = drift / missing.
set -euo pipefail
cd "$(dirname "$0")/.."

CANON="provian-agent-sdk/src/attest"
COPY="provian-backend/src/core/hardware"
drift=0
same() {
  if [ ! -f "$1" ] || [ ! -f "$2" ]; then
    echo "check-attest-parity: MISSING $1 or $2"
    drift=1
  elif ! cmp -s "$1" "$2"; then
    echo "check-attest-parity: DRIFT $2 differs from $1"
    drift=1
  fi
}
for name in x509 jwt types roots tpm2 gcp-confidential; do same "$CANON/$name.ts" "$COPY/$name.ts"; done
# The real quote both suites check.
same "$CANON/gce-cvm-ak-sample.test-support.ts" "$COPY/__fixtures__/gce-cvm-ak-sample.ts"
for dir in "$CANON" "$COPY"; do
  if [ ! -f "$dir/apple-app-attest-assertion.ts" ]; then echo "check-attest-parity: MISSING $dir/apple-app-attest-assertion.ts"; drift=1; fi
done
if [ "$drift" -ne 0 ]; then exit 1; fi
echo "check-attest-parity: ok (6 verifier files and the real sample, byte-identical in the SDK and the relay)"
