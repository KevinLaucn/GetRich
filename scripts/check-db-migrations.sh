#!/usr/bin/env bash
# Run the same migration runner as production on an isolated PostgreSQL database.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$PWD"
umask 077
scratch="$(mktemp -d "${TMPDIR:-/tmp}/getrich-migration-ci.XXXXXXXX")"
export COMPOSE_PROJECT_NAME="getrich-migration-ci-$(openssl rand -hex 8)"
export FACAI_COMPOSE_ENV_FILE="$scratch/fixture.env"
compose=(docker compose --env-file "$FACAI_COMPOSE_ENV_FILE" -f "$scratch/docker-compose.yml")
cleanup() {
  local result=$?
  trap - EXIT
  if [[ -f "$scratch/docker-compose.yml" ]]; then
    if (( result != 0 )); then "${compose[@]}" logs --no-color postgres >&2 || true; fi
    "${compose[@]}" down --volumes --remove-orphans >/dev/null || {
      echo "Unable to remove isolated Compose project: $COMPOSE_PROJECT_NAME" >&2
      result=1
    }
  fi
  rm -rf "$scratch"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$scratch/scripts" "$scratch/app/backend/migrations"
cp scripts/facai-db.sh "$scratch/scripts/"
cp app/backend/migrations/*.sql "$scratch/app/backend/migrations/"
: > "$FACAI_COMPOSE_ENV_FILE"
test_db_password="$(openssl rand -hex 32)"
mkdir -p "$scratch/secrets"
printf '%s\n' "$test_db_password" > "$scratch/secrets/owner"
# No dotenv, secrets, mounts, volumes or networks from the workbench enter this project.
postgres_image="$(sed -nE 's/^[[:space:]]*image: (postgres:16-alpine@sha256:[0-9a-f]{64})[[:space:]]*$/\1/p' docker-compose.example.yml)"
if [[ ! "$postgres_image" =~ ^postgres:16-alpine@sha256:[0-9a-f]{64}$ ]]; then
  echo 'Expected a pinned PostgreSQL 16 image in docker-compose.example.yml.' >&2
  exit 1
fi
cat > "$scratch/docker-compose.yml" <<YAML
services:
  postgres:
    image: $postgres_image
    environment:
      POSTGRES_USER: facai_owner
      POSTGRES_DB: facai
      POSTGRES_PASSWORD_FILE: /run/secrets/facai_pg_password
      POSTGRES_INITDB_ARGS: --auth-host=scram-sha-256
    secrets: [facai_pg_password]
    networks: [isolated]
    ports: ['127.0.0.1::5432']
    healthcheck:
      test: [CMD-SHELL, 'pg_isready -h 127.0.0.1 -U facai_owner -d facai']
      interval: 1s
      timeout: 3s
      retries: 45
  optional-role-secret-fixture:
    profiles: [optional-mail]
    image: $postgres_image
    secrets: [mail_db_password, pixel_db_password, webhook_db_password, sync_db_password]
secrets:
  facai_pg_password: {file: $scratch/secrets/owner}
  mail_db_password: {file: $scratch/secrets/app}
  pixel_db_password: {file: $scratch/secrets/pixel}
  webhook_db_password: {file: $scratch/secrets/webhook}
  sync_db_password: {file: $scratch/secrets/sync}
networks:
  # This throwaway database only publishes a random IPv4 loopback port for Node tests.
  isolated: {}
YAML

index=1
for file in "$scratch"/app/backend/migrations/*.sql; do
  name="$(basename "$file")"
  expected="$(printf '%04d' "$index")"
  if [[ ! "$name" =~ ^${expected}_[a-z0-9_]+\.sql$ ]]; then
    echo "Migration numbering or filename is invalid: expected ${expected}_*.sql, found $name." >&2
    exit 1
  fi
  printf '%s|%s\n' "$name" "$(shasum -a 256 "$file" | cut -d' ' -f1)" >> "$scratch/expected"
  index=$((index + 1))
done
count=$((index - 1))
"${compose[@]}" up -d --wait --wait-timeout 60 postgres
runner=(env FACAI_DEPLOY_DIR="$scratch" bash "$scratch/scripts/facai-db.sh")

"${runner[@]}" migrate > "$scratch/fresh.log" || { cat "$scratch/fresh.log"; exit 1; }
"${runner[@]}" psql -At -c 'SELECT version, checksum FROM facai.schema_migrations ORDER BY version' > "$scratch/fresh-versions"
diff -u "$scratch/expected" "$scratch/fresh-versions"
ledger() {
  "${runner[@]}" psql -At -c 'SELECT version, checksum, applied_at FROM facai.schema_migrations ORDER BY version'
}
ledger > "$scratch/first-ledger"
"${runner[@]}" migrate > "$scratch/repeat.log" || { cat "$scratch/repeat.log"; exit 1; }
if [[ "$(grep -c '^Already applied:' "$scratch/repeat.log")" != "$count" ]]; then
  echo 'The second migration run did not skip every recorded migration.' >&2
  exit 1
fi
ledger > "$scratch/repeat-ledger"
diff -u "$scratch/first-ledger" "$scratch/repeat-ledger"

# Roles are provisioned against the isolated DB before any profile starts.
# Use the repository script here: the fixture's secrets are outside its source tree.
role_runner=(env FACAI_DEPLOY_DIR="$scratch" bash "$root/scripts/facai-db.sh")
"${role_runner[@]}" mail-role
"${role_runner[@]}" pixel-role
"${role_runner[@]}" webhook-roles
ready_roles=$("${role_runner[@]}" psql -Atc "
SELECT count(*) FROM pg_authid
WHERE rolname IN ('getrich_mail_app','getrich_mail_pixel','getrich_mail_sync','getrich_mail_webhook')
  AND rolcanlogin AND rolpassword LIKE 'SCRAM-SHA-256%';")
[[ "$ready_roles" == 4 ]]
if [[ -n "$("${compose[@]}" --profile optional-mail ps -aq optional-role-secret-fixture)" ]]; then
  echo 'Role initialization unexpectedly started the optional Compose profile.' >&2
  exit 1
fi

for file in "$root"/app/backend/tests/*-smoke.sql; do
  # Some smoke scripts provide their own transaction; other scripts need an outer one.
  if grep -Eiq '^[[:space:]]*BEGIN;[[:space:]]*$' "$file"; then
    "${runner[@]}" psql -q < "$file" > "$scratch/sql-smoke.log" || { cat "$scratch/sql-smoke.log"; exit 1; }
  else
    { printf 'BEGIN;\n'; cat "$file"; printf '\nROLLBACK;\n'; } |
      "${runner[@]}" psql -q > "$scratch/sql-smoke.log" || { cat "$scratch/sql-smoke.log"; exit 1; }
  fi
  echo "Passed: $(basename "$file")"
done

fixture_bind="$("${compose[@]}" port postgres 5432)"
[[ "$fixture_bind" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
GETRICH_JOB_FIXTURE_PORT="${BASH_REMATCH[1]}" GETRICH_JOB_FIXTURE_PASSWORD="$test_db_password" \
  node "$root/app/backend/tests/background-jobs.mjs"
unset test_db_password

first_migration=("$scratch"/app/backend/migrations/0001_*.sql)
printf '\n-- Checksum drift fixture.\n' >> "${first_migration[0]}"
if "${runner[@]}" migrate > "$scratch/drift.log" 2>&1; then
  echo 'The migration runner accepted an edited applied file.' >&2
  exit 1
fi
grep -q 'Checksum mismatch; use a new numbered migration:' "$scratch/drift.log"
ledger > "$scratch/drift-ledger"
diff -u "$scratch/first-ledger" "$scratch/drift-ledger"
echo "Passed: $count fresh PostgreSQL migrations, no-op replay, checksum drift rejection and transactional schema smoke tests."
