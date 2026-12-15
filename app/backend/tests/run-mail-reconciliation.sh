#!/usr/bin/env bash
# Disposable PostgreSQL + loopback Mock Nylas only. No real mail, dotenv, or data.
set -euo pipefail
cd "$(dirname "$0")/../../.."
name="getrich-reconciliation-test-$(openssl rand -hex 8)"
owner=$(openssl rand -hex 32)
worker=$(openssl rand -hex 32)
db="reconciliation_fixture"
image="$(sed -nE 's/^[[:space:]]*image: (postgres:16-alpine@sha256:[0-9a-f]{64})[[:space:]]*$/\1/p' docker-compose.example.yml)"
if [[ ! "$image" =~ ^postgres:16-alpine@sha256:[0-9a-f]{64}$ ]]; then
  echo 'Expected a pinned PostgreSQL 16 image in docker-compose.example.yml.' >&2
  exit 1
fi
docker run -d --pull never --name "$name" -p 127.0.0.1::5432 -e POSTGRES_DB="$db"   -e POSTGRES_PASSWORD="$owner" -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 "$image" >/dev/null
trap 'docker rm -fv "$name" >/dev/null' EXIT
for _ in {1..45}; do
  if docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -d "$db" >/dev/null; then break; fi
  sleep 1
done
psql_fixture() { docker exec -i "$name" psql -q -X -U postgres -d "$db" -v ON_ERROR_STOP=1 "$@"; }
psql_fixture -c "CREATE SCHEMA facai"

for migration in app/backend/migrations/*.sql; do psql_fixture < "$migration"; done
psql_fixture -v worker="$worker" >/dev/null <<'SQL'
ALTER ROLE getrich_mail_sync PASSWORD :'worker';
SQL
address=$(docker port "$name" 5432/tcp)
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
GETRICH_RECONCILE_FIXTURE_OWNER="postgres://postgres:$owner@$address/$db" \
GETRICH_RECONCILE_FIXTURE_SYNC="postgres://getrich_mail_sync:$worker@$address/$db" \
cargo test --locked -p getrich-server --test mail_reconciliation -- --ignored
