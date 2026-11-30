#!/usr/bin/env bash
# Workload identities for project provian-ai. Idempotent: re-running it re-applies the same
# bindings, moves any service that drifted back, and removes broad grants again. Run as a
# project owner.
#
# Three identities, one rule: only the relay can read a product secret.
#
#   provian-relay-runtime   Cloud Run `provian-api` and nothing else.
#     project   roles/datastore.user                         product data
#     project   projects/provian-ai/roles/provianRelayRuntime  export + FCM send
#     project   roles/logging.logWriter                      runtime logs
#     secrets   roles/secretmanager.secretAccessor           ONLY the secrets provian-api mounts
#     archive   projects/provian-ai/roles/provianArchiveCreateOnly  create once + read
#     exports   roles/storage.objectCreator                  immutable export manifests
#     apks      roles/storage.objectViewer                   release APK reads
#     tasks     roles/cloudtasks.enqueuer on provian-github-webhooks, and
#               roles/iam.serviceAccountUser on provian-github-worker (task OIDC identity)
#   provian-static-runtime  every other product Cloud Run service on this project's default
#                           account (static sites, previews, test requester, proof seller). No role
#                           anywhere: Cloud Run collects their stdout logs without one.
#   provian-build           every Cloud Build build (deploy scripts pass it explicitly). Reads the
#                           build sources and the release APK bucket, writes images and logs. No
#                           secret, no database, no deploy power.
#
# The project's default compute account holds NOTHING. A service or build that forgets to name
# its identity runs as that account and can read no secret, no database and no bucket.
# Operator services (provian-ops, provian-ops-web, provian-console) and the x402 facilitator keep
# their own separate identities and grants; this script does not touch them.
#
# The relay holds no Editor, no firebase.admin, no importExportAdmin, no project-wide secret access,
# so it cannot delete the database or change its deletion protection / PITR, cannot delete or
# overwrite exports or Archive objects or change either bucket, and cannot disable or destroy a
# secret version. The Firestore service agent writes exports through provianFirestoreExportWriter
# (no delete), so an export can never be written over an existing one either.
#
# A NEW secret mounted on provian-api needs its own accessor grant (re-run this script after the
# mount exists, or grant it first); Cloud Run refuses the revision until it has one.
#   bash provian-backend/scripts/relay-iam-least-privilege.sh
set -euo pipefail

P=provian-ai
REGION=us-central1
SA=provian-relay-runtime@$P.iam.gserviceaccount.com
C="serviceAccount:$SA"
STATIC=provian-static-runtime@$P.iam.gserviceaccount.com
BUILD=provian-build@$P.iam.gserviceaccount.com
B="serviceAccount:$BUILD"
OLD=185909722463-compute@developer.gserviceaccount.com
O="serviceAccount:$OLD"
FSA="serviceAccount:service-185909722463@gcp-sa-firestore.iam.gserviceaccount.com"
# Every product Cloud Run service that is not the relay and has no identity of its own.
STATIC_SERVICES="provian-site provian-app provian-x402-proof-seller d477-test-requester ai-footprint ai-footprint-preview ricadsupport ricad-support-preview"

account() { # name display
  gcloud iam service-accounts describe "$1@$P.iam.gserviceaccount.com" --project "$P" >/dev/null 2>&1 \
    || gcloud iam service-accounts create "$1" --project "$P" --display-name "$2" --format=none
}
account provian-relay-runtime "Provian relay runtime (provian-api only)"
account provian-static-runtime "Provian static services (no permissions)"
account provian-build "Provian Cloud Build (images and logs only)"

role() { # id title description permissions
  if gcloud iam roles describe "$1" --project "$P" >/dev/null 2>&1; then
    gcloud iam roles update "$1" --project "$P" --title "$2" --description "$3" --permissions "$4" --quiet --format=none
  else
    gcloud iam roles create "$1" --project "$P" --title "$2" --description "$3" --permissions "$4" --stage GA --format=none
  fi
}
role provianRelayRuntime "Provian relay runtime" \
  "Product runtime only : weekly Firestore export and FCM send. No operator collector APIs or database/bucket/secret administration." \
  datastore.databases.export,datastore.operations.get,datastore.operations.list,cloudmessaging.messages.create
role provianArchiveCreateOnly "Provian Archive create-only" \
  "Create an object once and read it; no delete, overwrite, compose, or bucket change." \
  storage.objects.create,storage.objects.get
role provianFirestoreExportWriter "Firestore export writer (no overwrite)" \
  "Firestore service agent on the export bucket: write new export files, list and read them for import; no delete, so an existing export cannot be overwritten." \
  storage.buckets.get,storage.objects.create,storage.objects.list,storage.objects.get

# ── relay ────────────────────────────────────────────────────────────────────
for r in roles/datastore.user "projects/$P/roles/provianRelayRuntime" roles/logging.logWriter; do
  gcloud projects add-iam-policy-binding "$P" --member "$C" --role "$r" --condition=None --format=none
done
MOUNTED=$(gcloud run services describe provian-api --region "$REGION" --project "$P" \
    --format=json | python3 -c "import json,sys;c=json.load(sys.stdin)['spec']['template']['spec']['containers'][0];print('\n'.join(sorted({e['valueFrom']['secretKeyRef']['name'] for e in c.get('env',[]) if 'valueFrom' in e})))")
for s in $MOUNTED; do
  gcloud secrets add-iam-policy-binding "$s" --project "$P" --member "$C" --role roles/secretmanager.secretAccessor --format=none
done
# and NO other secret. A per-secret grant on a secret the relay does not mount is a route to
# another identity (harness-catalog-signing-key signs the daemon releases the agents run).
for s in $(gcloud secrets list --project "$P" --format='value(name.basename())'); do
  echo "$MOUNTED" | grep -qx "$s" && continue
  if gcloud secrets get-iam-policy "$s" --project "$P" --format=json | grep -q "\"$C\""; then
    gcloud secrets remove-iam-policy-binding "$s" --project "$P" --member "$C" --role roles/secretmanager.secretAccessor --format=none
  fi
done
gcloud storage buckets add-iam-policy-binding gs://provian-ai-pe-archive --member "$C" --role "projects/$P/roles/provianArchiveCreateOnly" --format=none
# The relay creates immutable multipart manifests; it cannot overwrite or delete them.
gcloud storage buckets add-iam-policy-binding gs://provian-ai-relay-exports --member "$C" --role roles/storage.objectCreator --format=none
gcloud storage buckets add-iam-policy-binding gs://provian-ai-relay-exports --member "$FSA" --role "projects/$P/roles/provianFirestoreExportWriter" --format=none
gcloud storage buckets add-iam-policy-binding gs://provian-ai-release-apks --member "$C" --role roles/storage.objectViewer --format=none
gcloud tasks queues add-iam-policy-binding provian-github-webhooks --location "$REGION" --project "$P" \
  --member "$C" --role roles/cloudtasks.enqueuer --format=none
gcloud iam service-accounts add-iam-policy-binding "provian-github-worker@$P.iam.gserviceaccount.com" --project "$P" \
  --member "$C" --role roles/iam.serviceAccountUser --format=none

# ── build ────────────────────────────────────────────────────────────────────
gcloud projects add-iam-policy-binding "$P" --member "$B" --role roles/logging.logWriter --condition=None --format=none
for b in run-sources-provian-ai-us-central1 provian-ai_cloudbuild provian-ai-release-apks; do
  gcloud storage buckets add-iam-policy-binding "gs://$b" --member "$B" --role roles/storage.objectViewer --format=none
done
gcloud artifacts repositories add-iam-policy-binding cloud-run-source-deploy --location "$REGION" --project "$P" \
  --member "$B" --role roles/artifactregistry.writer --format=none

# ── move workloads off the default account ───────────────────────────────────
current_sa() { gcloud run services describe "$1" --region "$REGION" --project "$P" --format='value(spec.template.spec.serviceAccountName)'; }
if [ "$(current_sa provian-api)" != "$SA" ]; then
  gcloud run services update provian-api --region "$REGION" --project "$P" --service-account "$SA" --quiet --format=none
fi
for s in $STATIC_SERVICES; do
  gcloud run services describe "$s" --region "$REGION" --project "$P" >/dev/null 2>&1 || continue
  if [ "$(current_sa "$s")" != "$STATIC" ]; then
    gcloud run services update "$s" --region "$REGION" --project "$P" --service-account "$STATIC" --quiet --format=none
  fi
done
# Refuse to strip the default account while anything still runs as it.
LEFT=$(gcloud run services list --project "$P" --format='value(metadata.name,spec.template.spec.serviceAccountName)' | awk -v o="$OLD" '$2==o{print $1}')
if [ -n "$LEFT" ]; then echo "still on the default account: $LEFT" >&2; exit 1; fi

# ── the default account holds nothing ────────────────────────────────────────
for r in roles/datastore.user "projects/$P/roles/provianRelayRuntime" roles/logging.logWriter \
         roles/editor roles/firebase.admin roles/datastore.importExportAdmin roles/secretmanager.secretAccessor; do
  gcloud projects remove-iam-policy-binding "$P" --member "$O" --role "$r" --condition=None --format=none 2>/dev/null || true
done
for s in $(gcloud secrets list --project "$P" --format='value(name.basename())'); do
  if gcloud secrets get-iam-policy "$s" --project "$P" --format=json | grep -q "\"$O\""; then
    gcloud secrets remove-iam-policy-binding "$s" --project "$P" --member "$O" --role roles/secretmanager.secretAccessor --format=none
  fi
done
gcloud storage buckets remove-iam-policy-binding gs://provian-ai-pe-archive --member "$O" --role "projects/$P/roles/provianArchiveCreateOnly" --format=none 2>/dev/null || true
gcloud storage buckets remove-iam-policy-binding gs://provian-ai-pe-archive --member "$O" --role roles/storage.objectAdmin --format=none 2>/dev/null || true
gcloud storage buckets remove-iam-policy-binding gs://provian-ai-relay-exports --member "$O" --role roles/storage.objectCreator --format=none 2>/dev/null || true
gcloud storage buckets remove-iam-policy-binding gs://provian-ai-relay-exports --member "$O" --role roles/storage.objectViewer --format=none 2>/dev/null || true
for b in run-sources-provian-ai-us-central1 provian-ai_cloudbuild provian-ai-release-apks; do
  gcloud storage buckets remove-iam-policy-binding "gs://$b" --member "$O" --role roles/storage.objectViewer --format=none 2>/dev/null || true
done
gcloud artifacts repositories remove-iam-policy-binding cloud-run-source-deploy --location "$REGION" --project "$P" \
  --member "$O" --role roles/artifactregistry.writer --format=none 2>/dev/null || true
gcloud tasks queues remove-iam-policy-binding provian-github-webhooks --location "$REGION" --project "$P" \
  --member "$O" --role roles/cloudtasks.enqueuer --format=none 2>/dev/null || true
gcloud iam service-accounts remove-iam-policy-binding "provian-github-worker@$P.iam.gserviceaccount.com" --project "$P" \
  --member "$O" --role roles/iam.serviceAccountUser --format=none 2>/dev/null || true
# Remove the former operator billing-reader grant while preserving every other ACL.
tmp=$(mktemp)
bq show --format=prettyjson "$P:billing_export" | python3 -c "
import json,sys;d=json.load(sys.stdin);print(json.dumps({'access':[a for a in d['access'] if a.get('userByEmail') not in ('$OLD','$SA')]}))" > "$tmp"
bq update --source "$tmp" "$P:billing_export" >/dev/null; rm -f "$tmp"

gcloud storage buckets remove-iam-policy-binding gs://provian-ai-relay-exports --member "$FSA" --role roles/storage.admin --format=none 2>/dev/null || true
# a 365-day UNLOCKED retention policy on the export bucket, matching its 365-day
# lifecycle and Archive-class minimum billing. No export younger than a year can be deleted or
# replaced by anyone, including the Firestore service agent (which holds storage.objects.delete).
# The Archive bucket deliberately has none: no export can produce a `.pea` object name.
gcloud storage buckets update gs://provian-ai-relay-exports --retention-period=31536000s --format=none
# the legacy default Cloud Build account runs no build here and holds no role.
gcloud projects remove-iam-policy-binding "$P" --member serviceAccount:185909722463@cloudbuild.gserviceaccount.com --role roles/cloudbuild.builds.builder --condition=None --format=none 2>/dev/null || true

echo "relay runtime account project roles:"
gcloud projects get-iam-policy "$P" --flatten='bindings[].members' --filter="bindings.members:$SA" --format='value(bindings.role)'
echo "default compute account project roles (expected none):"
gcloud projects get-iam-policy "$P" --flatten='bindings[].members' --filter="bindings.members:$OLD" --format='value(bindings.role)'
