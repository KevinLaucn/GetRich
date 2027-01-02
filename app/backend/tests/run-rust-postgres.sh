#!/usr/bin/env bash
# All DB-backed Rust regressions. No current deployment config, mounts, or real providers.
set -euo pipefail
cd "$(dirname "$0")/../../.."

image="$(sed -nE 's/^[[:space:]]*image: (postgres:16-alpine@sha256:[0-9a-f]{64})[[:space:]]*$/\1/p' docker-compose.example.yml)"
if [[ ! "$image" =~ ^postgres:16-alpine@sha256:[0-9a-f]{64}$ ]]; then
  echo 'Expected a pinned PostgreSQL 16 image in docker-compose.example.yml.' >&2
  exit 1
fi

# Build before starting the fixture so compilation does not hold it open.
cargo build --locked --bin getrich-bootstrap

umask 077
scratch="$(mktemp -d "${TMPDIR:-/tmp}/getrich-rust-postgres.XXXXXXXX")"
name="getrich-rust-postgres-$(openssl rand -hex 12)"
containers=()
cleanup() {
  local result=$?
  trap - EXIT
  for container in ${containers[@]+"${containers[@]}"}; do
    if ! docker rm -fv "$container" >/dev/null; then
      echo "Unable to remove isolated PostgreSQL container: $container" >&2
      result=1
    fi
  done
  rm -rf "$scratch"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

owner_password="$(openssl rand -hex 32)"
app_password="$(openssl rand -hex 32)"
webhook_password="$(openssl rand -hex 32)"
sync_password="$(openssl rand -hex 32)"
pixel_password="$(openssl rand -hex 32)"

# The migrations create cluster-wide roles. Give each case its own PostgreSQL
# instance as well as an empty database so bootstrap and test data stay independent.
start_fixture() {
  local db="$1" i container port
  printf 'POSTGRES_PASSWORD=%s\nPOSTGRES_USER=facai_owner\nPOSTGRES_DB=%s\nPOSTGRES_INITDB_ARGS=--auth-host=scram-sha-256\n' \
    "$owner_password" "$db" > "$scratch/postgres.env"
  container="$(docker run -d --name "$name-$db" --env-file "$scratch/postgres.env" -p 127.0.0.1::5432 "$image")"
  containers+=("$container")

  for (( i = 0; i < 60; i++ )); do
    if docker exec "$container" pg_isready -h 127.0.0.1 -U facai_owner -d "$db" >/dev/null 2>&1; then break; fi
    sleep 1
  done
  docker exec "$container" pg_isready -h 127.0.0.1 -U facai_owner -d "$db"
  fixture_address="$(docker port "$container" 5432/tcp)"
  [[ "$fixture_address" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
  port="${BASH_REMATCH[1]}"
  (( port > 1023 && port != 5432 ))

  POSTGRES_PASSWORD="$owner_password" \
    GETRICH_MAIL_DB_PASSWORD="$app_password" \
    GETRICH_WEBHOOK_DB_PASSWORD="$webhook_password" \
    GETRICH_SYNC_DB_PASSWORD="$sync_password" \
    GETRICH_PIXEL_DB_PASSWORD="$pixel_password" \
    FACAI_MAIL_DB_HOST=127.0.0.1 FACAI_MAIL_DB_PORT="$port" FACAI_MAIL_DB_NAME="$db" \
    cargo run --locked -q --bin getrich-bootstrap
}

start_fixture provider_settings_fixture
provider_address="$fixture_address"
# Routine actions leave an active Gmail account and queued sends. Provider
# verification must start without any authorized mailboxes.
start_fixture routines_fixture
routines_address="$fixture_address"
start_fixture reconciliation_fixture
reconciliation_address="$fixture_address"
docker exec -i "$name-reconciliation_fixture" psql -X -U facai_owner \
  -d reconciliation_fixture -v ON_ERROR_STOP=1 < app/backend/tests/mail-archive-repair-smoke.sql
start_fixture getrich_push_test
push_address="$fixture_address"
start_fixture integrations_e2e_fixture
e2e_address="$fixture_address"
# The real supervisors claim global work. Separate clusters prevent them
# from consuming parallel tests' accounts, requests, or send jobs.
start_fixture gmail_sync_supervisor_fixture
sync_supervisor_address="$fixture_address"
start_fixture gmail_send_supervisor_fixture
send_supervisor_address="$fixture_address"
# Staging lifecycle exercises the actual system mail-send queue claim. Other
# integration fixtures leave unrelated Gmail jobs, so it must own its queue.
start_fixture mail_r2_cache_fixture
mail_r2_cache_address="$fixture_address"
start_fixture mail_translation_fixture
translation_address="$fixture_address"
start_fixture crm_fixture
crm_address="$fixture_address"
start_fixture webdav_fixture
webdav_address="$fixture_address"
# Native chat mutates its own connection registry and messages. Keep those
# records out of every other fixture and run through the least-privileged app role.
start_fixture chat_core_fixture
chat_core_address="$fixture_address"
# Public HTTP authorization and guest lifecycle tests get their own mutable native connection.
start_fixture website_chat_http_fixture
website_chat_http_address="$fixture_address"
GETRICH_CHAT_CORE_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$chat_core_address/chat_core_fixture" \
  cargo test --locked -p getrich-db --test chat_core_scope --test chat_send_intents --test chat_native_read --test chat_changes -- --ignored

# Credential cutover owns a separate database with no concurrent app pool.
start_fixture credential_rotation_fixture
credential_rotation_address="$fixture_address"
GETRICH_CREDENTIAL_ROTATION_OWNER_DB_URL="postgres://facai_owner:$owner_password@$credential_rotation_address/credential_rotation_fixture" \
GETRICH_CREDENTIAL_ROTATION_APP_DB_URL="postgres://getrich_mail_app:$app_password@$credential_rotation_address/credential_rotation_fixture" \
  cargo test --locked -p getrich-db --test credential_rotation -- --ignored

start_fixture integration_oauth_fixture
integration_oauth_address="$fixture_address"
GETRICH_INTEGRATION_OAUTH_TEST_DB_URL="postgres://facai_owner:$owner_password@$integration_oauth_address/integration_oauth_fixture" \
  cargo test --locked -p getrich-db --test integration_oauth_intents -- --ignored

GETRICH_CHAT_CORE_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$chat_core_address/chat_core_fixture" \
GETRICH_WEBSITE_CHAT_HTTP_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$website_chat_http_address/website_chat_http_fixture" \
GETRICH_PROVIDER_SETTINGS_SYNC_DB_URL="postgres://getrich_mail_sync:$sync_password@$provider_address/provider_settings_fixture" \
GETRICH_PROVIDER_SETTINGS_WEBHOOK_DB_URL="postgres://getrich_mail_webhook:$webhook_password@$provider_address/provider_settings_fixture" \
GETRICH_PROVIDER_SETTINGS_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$provider_address/provider_settings_fixture" \
GETRICH_ROUTINES_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$routines_address/routines_fixture" \
GETRICH_PROVIDER_SETTINGS_OWNER_DB_URL="postgres://facai_owner:$owner_password@$provider_address/provider_settings_fixture" \
  GETRICH_INTEGRATIONS_E2E_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$e2e_address/integrations_e2e_fixture" \
  GETRICH_INTEGRATIONS_E2E_OWNER_DB_URL="postgres://facai_owner:$owner_password@$e2e_address/integrations_e2e_fixture" \
  GETRICH_GMAIL_SYNC_SUPERVISOR_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$sync_supervisor_address/gmail_sync_supervisor_fixture" \
  GETRICH_GMAIL_SEND_SUPERVISOR_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$send_supervisor_address/gmail_send_supervisor_fixture" \
  GETRICH_GMAIL_PIXEL_TEST_DB_URL="postgres://getrich_mail_pixel:$pixel_password@$send_supervisor_address/gmail_send_supervisor_fixture" \
  GETRICH_MAIL_R2_CACHE_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$mail_r2_cache_address/mail_r2_cache_fixture" \
  GETRICH_MAIL_R2_CACHE_OWNER_DB_URL="postgres://facai_owner:$owner_password@$mail_r2_cache_address/mail_r2_cache_fixture" \
  GETRICH_MAIL_TRANSLATION_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$translation_address/mail_translation_fixture" \
  GETRICH_CRM_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$crm_address/crm_fixture" \
  GETRICH_CRM_OWNER_DB_URL="postgres://facai_owner:$owner_password@$crm_address/crm_fixture" \
  GETRICH_WEBDAV_TEST_DB_URL="postgres://getrich_mail_app:$app_password@$webdav_address/webdav_fixture" \
  GETRICH_RECONCILE_FIXTURE_OWNER="postgres://facai_owner:$owner_password@$reconciliation_address/reconciliation_fixture" \
  GETRICH_RECONCILE_FIXTURE_SYNC="postgres://getrich_mail_sync:$sync_password@$reconciliation_address/reconciliation_fixture" \
  GETRICH_PUSH_TEST_OWNER_URL="postgres://facai_owner:$owner_password@$push_address/getrich_push_test" \
  GETRICH_PUSH_TEST_APP_URL="postgres://getrich_mail_app:$app_password@$push_address/getrich_push_test" \
  cargo test --locked -p getrich-server "$@" -- --ignored
