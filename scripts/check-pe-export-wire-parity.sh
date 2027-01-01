#!/usr/bin/env bash
#
# check-pe-export-wire-parity.sh — the PE export format (`provian.pe-export.v1`) and the work
# receipt format (`provian.receipt.v1`), with their verification rules, are each ONE file kept
# byte-identical in the SDK, the app, the relay, the website's receipt page and the MCP server. Drift would make one
# of them produce a file another refuses.
#
# Exit codes: 0 = identical, 1 = drift / missing.
set -euo pipefail
cd "$(dirname "$0")/.."

drift=0
for name in pe-export-wire receipt-wire; do
  CANON="provian-agent-sdk/src/$name.ts"
  if [ ! -f "$CANON" ]; then
    echo "check-pe-export-wire-parity: MISSING $CANON"
    exit 1
  fi
  for copy in "src/core/meter/$name.ts" "provian-backend/src/core/meter/$name.ts" "provian-website/src/lib/receipt/$name.ts" "provian-mcp/src/receipt/$name.ts"; do
    if [ ! -f "$copy" ]; then
      echo "check-pe-export-wire-parity: MISSING $copy"
      drift=1
    elif ! cmp -s "$CANON" "$copy"; then
      echo "check-pe-export-wire-parity: DRIFT $copy differs from $CANON"
      drift=1
    fi
  done
done
# The app reads a receipt request by the same rules the SDK writes one.
if ! cmp -s provian-agent-sdk/src/receipt-request.ts src/core/meter/receipt-request.ts; then
  echo "check-pe-export-wire-parity: DRIFT src/core/meter/receipt-request.ts differs from provian-agent-sdk/src/receipt-request.ts (or is missing)"
  drift=1
fi
# The app reads a halt link by the same rules the SDK writes one.
if ! cmp -s provian-agent-sdk/src/agent-halt-link.ts src/core/agents/agent-halt-link.ts; then
  echo "check-pe-export-wire-parity: DRIFT src/core/agents/agent-halt-link.ts differs from provian-agent-sdk/src/agent-halt-link.ts (or is missing)"
  drift=1
fi
# Each package's keccak adapter exists beside its copy. The SDK's and the app's are identical; the
# relay's uses its own library.
if ! cmp -s provian-agent-sdk/src/export-hash.ts src/core/meter/export-hash.ts || [ ! -f provian-backend/src/core/meter/export-hash.ts ]; then
  echo "check-pe-export-wire-parity: DRIFT export-hash.ts adapters differ (or one is missing)"
  drift=1
fi
# The receipt page also carries the act and batch rules and the two hash adapters.
for name in meter-wire meter-hash export-hash; do
  if ! cmp -s "provian-agent-sdk/src/$name.ts" "provian-website/src/lib/receipt/$name.ts"; then
    echo "check-pe-export-wire-parity: DRIFT provian-website/src/lib/receipt/$name.ts differs from provian-agent-sdk/src/$name.ts (or is missing)"
    drift=1
  fi
done
# The MCP server's keccak adapter is the relay's, and its archive types are the page's.
if ! cmp -s provian-backend/src/core/meter/export-hash.ts provian-mcp/src/receipt/export-hash.ts || ! cmp -s provian-website/src/lib/receipt/pe-archive-wire.ts provian-mcp/src/receipt/pe-archive-wire.ts; then
  echo "check-pe-export-wire-parity: DRIFT provian-mcp/src/receipt/export-hash.ts or pe-archive-wire.ts differs from its original (or is missing)"
  drift=1
fi
# What the page and the MCP server trust, and how they read Base, is the SDK's own text.
for block in '/^export const RECEIPT_PINS/,/^});/p' '/^export function receiptChainFrom/,/^}/p'; do
  want="$(sed -n "$block" provian-agent-sdk/src/receipt.ts)"
  for copy in provian-website/src/lib/receipt/verify.ts provian-mcp/src/receipt/check.ts; do
    if [ -z "$want" ] || [ "$want" != "$(sed -n "$block" "$copy")" ]; then
      echo "check-pe-export-wire-parity: DRIFT $copy differs from provian-agent-sdk/src/receipt.ts in $block"
      drift=1
    fi
  done
done
if [ "$drift" -ne 0 ]; then exit 1; fi
echo "check-pe-export-wire-parity: ok (pe-export-wire + receipt-wire, 5 copies each byte-identical; the receipt page's and the MCP server's verifiers are the SDK's)"
