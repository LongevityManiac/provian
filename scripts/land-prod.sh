#!/usr/bin/env bash
# Land master and move prod to it in one atomic push, then prove both refs on origin.
#
#   scripts/land-prod.sh            (run from anywhere inside the repository; npm run land:prod)
#
# prod must equal master on origin after every landed unit. Pushing a local `prod` branch is the
# trap this script replaces: a stale local prod is refused as non-fast-forward while master in the
# same push lands, and the miss goes unnoticed. This script never reads a local prod branch. It
# pushes the local master to both refs/heads/master and refs/heads/prod with --atomic (both move
# or neither does), then reads origin back with ls-remote and exits non-zero unless both refs equal
# the master it pushed. A ref origin cannot confirm counts as not landed. There is no override.
set -euo pipefail

repo_root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
cd "$repo_root"
remote="${LAND_PROD_REMOTE:-origin}"

master="$(git rev-parse --verify refs/heads/master)"

if ! git push --atomic "$remote" "$master:refs/heads/master" "$master:refs/heads/prod"; then
  {
    echo "Refusing: the atomic push of master ${master:0:12} to master and prod on $remote failed; neither ref moved."
    echo "If origin/master moved, rebase onto it (git pull --rebase origin master) and run this again."
    echo "If the push touches .github/workflows over HTTPS, run it with LAND_PROD_REMOTE set to the SSH URL."
  } >&2
  exit 1
fi

remote_master="$(git ls-remote "$remote" refs/heads/master | cut -f1)"
remote_prod="$(git ls-remote "$remote" refs/heads/prod | cut -f1)"
if [ "$remote_master" != "$master" ] || [ "$remote_prod" != "$master" ]; then
  {
    echo "Refusing: origin does not show both refs at the pushed master ${master:0:12}."
    echo "  master: ${remote_master:-unreadable}"
    echo "  prod:   ${remote_prod:-unreadable}"
  } >&2
  exit 1
fi

git fetch --quiet "$remote" master prod 2>/dev/null || true
echo "Landed: $remote master = prod = ${master:0:12}"
