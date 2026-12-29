#!/usr/bin/env bash
# Prepare a fresh clone for the full root Vitest suite. No deployment or signing.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(node -p 'process.versions.node')" != "$(cat .nvmrc)" ]]; then
  echo "Select Node $(cat .nvmrc) before running setup:tests." >&2
  exit 1
fi
command -v forge >/dev/null || { echo "Install Foundry (forge) first. For app tests alone use npm ci and npm run test:app." >&2; exit 1; }
revision=20229367b3ad8a5d5bc5de4dbd62652eaf960c8d
git cat-file -e "$revision^{commit}" 2>/dev/null || {
  echo "Historical fixtures need full history. Run git fetch --unshallow and retry." >&2
  exit 1
}
git submodule update --init --recursive
npm ci --ignore-scripts
npm run postinstall
# Operator script tests import the SDK build, server modules and the MCP compiler.
# Skip package install hooks here so testing never installs an observer helper.
for package in provian-agent-sdk provian-backend provian-mcp contracts; do
  npm ci --prefix "$package" --ignore-scripts
done
(
  cd provian-agent-sdk
  # Use the committed protocol proof. Release builds refresh it through live RPCs.
  node node_modules/typescript/bin/tsc -p tsconfig.build.json
  node scripts/copy-assets.js
)
# Keep the two artifact sets separate. Including Solidity tests changes compiler output.
# The historical succession fixtures need the predecessor ABI, never today's
# constructors. Use only the pinned sources and the same OpenZeppelin release.
legacy=node_modules/.cache/provian-pvt10
mkdir -p "$legacy"
git archive "$revision" contracts/src contracts/foundry.toml | tar -xf - -C "$legacy"
mkdir -p "$legacy/contracts/node_modules/@openzeppelin"
cp -R contracts/node_modules/@openzeppelin/contracts "$legacy/contracts/node_modules/@openzeppelin/"
# Each compilation uses an independent source root or output and cache pair.
forge build --root "$legacy/contracts" --skip test --ast &
previous=$!
bash scripts/recourse/build-pvt11.sh &
current=$!
forge build --root contracts --skip test --ast &
general=$!
failed=0
for job in "$previous" "$current" "$general"; do
  wait "$job" || failed=1
done
exit "$failed"
