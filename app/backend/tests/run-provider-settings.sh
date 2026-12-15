#!/usr/bin/env bash
# Isolated provider settings contract/DB regression; no real app or vendor.
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 077
fixture="$(mktemp -d "${TMPDIR:-/tmp}/getrich-provider-settings.XXXXXXXX")"
name="getrich-provider-settings-$(openssl rand -hex 8)"
cleanup() {
  local result=$?
  trap - EXIT
  docker rm -fv "$name" >/dev/null 2>&1 || true
  rm -rf "$fixture"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

postgres_image="$(sed -nE 's/^[[:space:]]*image: (postgres:16-alpine@sha256:[0-9a-f]{64})[[:space:]]*$/\1/p' docker-compose.example.yml)"
[[ "$postgres_image" =~ ^postgres:16-alpine@sha256:[0-9a-f]{64}$ ]]
export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
export GETRICH_MAIL_DB_PASSWORD="$(openssl rand -hex 32)"
export GETRICH_WEBHOOK_DB_PASSWORD="$(openssl rand -hex 32)"
export GETRICH_SYNC_DB_PASSWORD="$(openssl rand -hex 32)"
export GETRICH_PIXEL_DB_PASSWORD="$(openssl rand -hex 32)"
printf 'POSTGRES_PASSWORD=%s\nPOSTGRES_USER=facai_owner\nPOSTGRES_DB=facai\nPOSTGRES_INITDB_ARGS=--auth-host=scram-sha-256\n' \
  "$POSTGRES_PASSWORD" > "$fixture/postgres.env"
docker run -d --name "$name" --env-file "$fixture/postgres.env" -p 127.0.0.1::5432 "$postgres_image" >/dev/null
for (( i = 0; i < 45; i++ )); do
  if docker exec "$name" pg_isready -h 127.0.0.1 -U facai_owner -d facai >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$name" pg_isready -h 127.0.0.1 -U facai_owner -d facai >/dev/null
bind="$(docker port "$name" 5432/tcp)"
[[ "$bind" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
port="${BASH_REMATCH[1]}"
FACAI_MAIL_DB_HOST=127.0.0.1 FACAI_MAIL_DB_PORT="$port" FACAI_MAIL_DB_NAME=facai \
  cargo run --locked -q --bin getrich-bootstrap
GETRICH_PROVIDER_SETTINGS_TEST_DB_URL="postgres://getrich_mail_app:$GETRICH_MAIL_DB_PASSWORD@127.0.0.1:$port/facai" \
  cargo test --locked -p getrich-server --test provider_settings -- --ignored
