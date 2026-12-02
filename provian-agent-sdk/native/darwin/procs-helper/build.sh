#!/usr/bin/env bash
# Build provian-procs (universal arm64 + x86_64, macOS 11+) and embed it in the SDK as
# src/observer/procs-helper-darwin.generated.ts. The linker ad-hoc signs each slice.
set -euo pipefail
cd "$(dirname "$0")"
OUT="${1:-$(mktemp -d)/provian-procs}"
clang -O2 -Wall -Wextra -Werror -arch arm64 -arch x86_64 -mmacosx-version-min=11.0 -o "$OUT" provian-procs.c
node ../../../scripts/embed-procs-helper.mjs "$OUT" provian-procs.c ../../../src/observer/procs-helper-darwin.generated.ts
