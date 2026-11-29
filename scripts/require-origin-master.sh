#!/usr/bin/env bash
# Refuse to deploy from a HEAD that does not contain origin/master.
#
#   scripts/require-origin-master.sh            (run from anywhere inside the repository)
#
# Every deploy script calls this first. It fetches origin's master and exits non-zero, naming each
# commit on origin/master that HEAD lacks, unless HEAD contains origin/master. Deploying a head
# that lacks a commit someone else already landed would ship a build that silently drops their
# work. A fetch that fails also refuses: when origin cannot be read, whether HEAD is current is
# unknown, and unknown blocks. There is no override.
set -euo pipefail

repo_root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
cd "$repo_root"

if ! git fetch --quiet origin master 2>/dev/null; then
  echo "Refusing to deploy: could not fetch origin/master, so this checkout's HEAD cannot be shown to contain it." >&2
  exit 1
fi

head="$(git rev-parse HEAD)"
origin="$(git rev-parse FETCH_HEAD)"
if git merge-base --is-ancestor "$origin" "$head"; then
  exit 0
fi

missing="$(git log --format='  %h %s' "$head..$origin")"
count="$(git rev-list --count "$head..$origin")"
{
  echo "Refusing to deploy: HEAD ${head:0:12} is missing ${count} commit(s) on origin/master:"
  echo "$missing"
  echo "Rebase onto origin/master (git pull --rebase origin master) and deploy from the rebased head."
} >&2
exit 1
