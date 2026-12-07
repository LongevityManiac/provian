#!/usr/bin/env bash
set -euo pipefail

# Dev/admin smoke test for relay -> phone push (2026-07-06).
#
# Sends a REAL test push to a wallet's registered tokens via the deployed
# POST /v1/internal/admin/test-push endpoint, so you can confirm delivery on a
# physical device (Expo AND native FCM) before the on-device push checks run.
#
# Usage:
#   ./scripts/send-test-push.sh <user_id | 0xWalletAddress> [title] [body]
#
# Auth: the endpoint is gated by scheduler auth, which accepts only an OIDC identity
# token for the Cloud Scheduler service account. This script mints one by impersonating
# that account; the active gcloud account needs roles/iam.serviceAccountTokenCreator on
# it. The token is handed to curl via a stdin config file (`-K -`), NEVER on the argv —
# a header on the command line is visible to any other user via the process list (ps)
# and lands in shell history.
#
# Env overrides: PROVIAN_API_URL (default https://api.provian.ai),
# OIDC_AUDIENCE (default PROVIAN_API_URL; must be one of the relay's CLOUD_RUN_SERVICE_URL
# audiences), SCHEDULER_SA (default provian-scheduler@provian-ai.iam.gserviceaccount.com).

TARGET="${1:?Usage: send-test-push.sh <user_id|0xWalletAddress> [title] [body]}"
TITLE="${2:-Provian test push}"
BODY="${3:-If you can read this, relay -> phone push works.}"

BASE_URL="${PROVIAN_API_URL:-https://api.provian.ai}"
AUDIENCE="${OIDC_AUDIENCE:-$BASE_URL}"
SCHEDULER_SA="${SCHEDULER_SA:-provian-scheduler@provian-ai.iam.gserviceaccount.com}"

ID_TOKEN="$(gcloud auth print-identity-token \
  --impersonate-service-account="$SCHEDULER_SA" \
  --audiences="$AUDIENCE" \
  --include-email 2>/dev/null)"
if [ -z "$ID_TOKEN" ]; then
  echo "Could not mint an identity token for $SCHEDULER_SA (need roles/iam.serviceAccountTokenCreator on it)." >&2
  exit 1
fi

# 0x-prefixed target = wallet address; otherwise treat as a relay user id.
# NOTE: the user-id field is `target_user_id`, NOT `user_id` - the backend's
# anti-spoofing middleware strips `user_id` from every request body.
if [[ "$TARGET" == 0x* ]]; then
  FIELD="wallet_address"
else
  FIELD="target_user_id"
fi

BODY_JSON="$(FIELD="$FIELD" TARGET="$TARGET" TITLE="$TITLE" BODY="$BODY" python3 - <<'PY'
import json, os
print(json.dumps({
    os.environ["FIELD"]: os.environ["TARGET"],
    "title": os.environ["TITLE"],
    "body": os.environ["BODY"],
}))
PY
)"

echo "POST $BASE_URL/v1/internal/admin/test-push  ($FIELD=$TARGET)"
# The identity token goes in via a stdin curl config (`-K -`), so it never appears on the
# process argv. The body is not secret and stays on `-d`.
printf 'header = "Authorization: Bearer %s"\n' "$ID_TOKEN" | curl -sS -X POST "$BASE_URL/v1/internal/admin/test-push" \
  -H "Content-Type: application/json" \
  -d "$BODY_JSON" \
  -K -
echo
