#!/usr/bin/env bash
# Records every read of a secret and alerts the operator on IAM changes. Idempotent; run as a
# project owner.
#
#   1. Data Access audit logs (DATA_READ, ADMIN_READ) for Secret Manager across the project, so each
#      read of a money key (pvt-minter-key, the gas and keeper keys) and every other secret is
#      recorded with the identity that read it.
#   2. A log-based alert to the primary on-call email for any IAM policy change in the project
#      (project, service accounts, secrets, buckets, Cloud Run services, queues, repositories).
#   3. A log-based alert for any service-account key created or uploaded.
#   bash provian-backend/scripts/security-audit-alerts.sh
set -euo pipefail

P=provian-ai
CHANNEL_NAME="Provian — primary on-call"

# ── 1. audit config ──────────────────────────────────────────────────────────
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
gcloud projects get-iam-policy "$P" --format=json > "$tmp"
python3 - "$tmp" <<'EOF'
import json, sys
p = sys.argv[1]
d = json.load(open(p))
cfgs = d.setdefault('auditConfigs', [])
svc = next((c for c in cfgs if c.get('service') == 'secretmanager.googleapis.com'), None)
if svc is None:
    svc = {'service': 'secretmanager.googleapis.com', 'auditLogConfigs': []}
    cfgs.append(svc)
have = {c['logType'] for c in svc['auditLogConfigs']}
for t in ('DATA_READ', 'ADMIN_READ'):
    if t not in have:
        svc['auditLogConfigs'].append({'logType': t})
# Nothing is exempt: every reader is recorded.
for c in svc['auditLogConfigs']:
    c.pop('exemptedMembers', None)
json.dump(d, open(p, 'w'))
EOF
gcloud projects set-iam-policy "$P" "$tmp" --format=none

# ── 2 and 3. alerts ──────────────────────────────────────────────────────────
CHANNEL=$(gcloud beta monitoring channels list --project "$P" --filter="displayName=\"$CHANNEL_NAME\"" --format='value(name)' | head -1)
[ -n "$CHANNEL" ] || { echo "notification channel '$CHANNEL_NAME' not found" >&2; exit 1; }

policy() { # display-name filter documentation
  local existing
  existing=$(gcloud alpha monitoring policies list --project "$P" --filter="displayName=\"$1\"" --format='value(name)' | head -1)
  local body; body=$(mktemp)
  python3 - "$1" "$2" "$3" "$CHANNEL" > "$body" <<'EOF'
import json, sys
name, flt, doc, channel = sys.argv[1:5]
print(json.dumps({
  "displayName": name,
  "combiner": "OR",
  "conditions": [{"displayName": name, "conditionMatchedLog": {"filter": flt}}],
  "alertStrategy": {"notificationRateLimit": {"period": "300s"}, "autoClose": "1800s"},
  "notificationChannels": [channel],
  "documentation": {"content": doc, "mimeType": "text/markdown"},
  "severity": "CRITICAL",
  "enabled": True,
}))
EOF
  if [ -n "$existing" ]; then
    gcloud alpha monitoring policies update "$existing" --project "$P" --policy-from-file="$body" --format=none
  else
    gcloud alpha monitoring policies create --project "$P" --policy-from-file="$body" --format=none
  fi
  rm -f "$body"
}

policy "Provian — IAM policy changed" \
  'logName:"cloudaudit.googleapis.com%2Factivity" AND (protoPayload.methodName:"SetIamPolicy" OR protoPayload.methodName="storage.setIamPermissions") AND severity!=ERROR' \
  "An IAM policy changed in provian-ai. Check protoPayload.authenticationInfo.principalEmail and the resource; if it was not you, review the binding at once."
policy "Provian — service-account key created" \
  'logName:"cloudaudit.googleapis.com%2Factivity" AND (protoPayload.methodName="google.iam.admin.v1.CreateServiceAccountKey" OR protoPayload.methodName="google.iam.admin.v1.UploadServiceAccountKey")' \
  "A service-account key was created or uploaded in provian-ai. Long-lived keys are not used here; if this was not you, delete the key and the account's bindings at once."

echo "audit config:"; gcloud projects get-iam-policy "$P" --format=json | python3 -c "import json,sys;print(json.load(sys.stdin).get('auditConfigs'))"
echo "alerts:"; gcloud alpha monitoring policies list --project "$P" --format='value(displayName,enabled)' | grep -E "IAM policy changed|key created"
