#!/usr/bin/env bash
# Check the legacy ledger on isolated PostgreSQL and optionally verify the Rust
# production bootstrap can adopt it. Pass an absolute path to getrich-bootstrap.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$PWD"
bootstrap_binary="${1:-}"
if [[ -n "$bootstrap_binary" && ( "$bootstrap_binary" != /* || ! -x "$bootstrap_binary" ) ]]; then
  echo 'Expected the absolute path to a built getrich-bootstrap executable.' >&2
  exit 2
fi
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

mkdir -p "$scratch/scripts" "$scratch/app/backend/migrations" "$scratch/migration-source" "$scratch/sql-fixtures"
cp scripts/facai-db.sh "$scratch/scripts/"
# Keep one immutable snapshot for fresh/upgrade checks; only the deployment
# copy is edited later for the intentional checksum-drift assertion.
cp app/backend/migrations/*.sql "$scratch/migration-source/"
cp app/backend/tests/*-smoke.sql "$scratch/sql-fixtures/"
cp "$scratch"/migration-source/*.sql "$scratch/app/backend/migrations/"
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
  # This throwaway database only publishes a random IPv4 loopback port for the Rust queue test.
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

for file in "$scratch"/sql-fixtures/*-smoke.sql; do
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
fixture_port="${BASH_REMATCH[1]}"
GETRICH_JOB_FIXTURE_PORT="$fixture_port" GETRICH_JOB_FIXTURE_PASSWORD="$test_db_password" \
  cargo test --locked -p getrich-db --test background_jobs -- --ignored

if [[ -n "$bootstrap_binary" ]]; then
  bootstrap_fixture() {
    POSTGRES_PASSWORD="$test_db_password" \
      GETRICH_MAIL_DB_PASSWORD="$(cat "$scratch/secrets/app")" \
      GETRICH_WEBHOOK_DB_PASSWORD="$(cat "$scratch/secrets/webhook")" \
      GETRICH_SYNC_DB_PASSWORD="$(cat "$scratch/secrets/sync")" \
      GETRICH_PIXEL_DB_PASSWORD="$(cat "$scratch/secrets/pixel")" \
      FACAI_MAIL_DB_HOST=127.0.0.1 FACAI_MAIL_DB_PORT="$fixture_port" FACAI_MAIL_DB_NAME=facai \
      "$bootstrap_binary"
  }
  "${runner[@]}" psql -q -c "INSERT INTO facai.workspaces (slug, name) VALUES ('bootstrap-fixture', 'Preserved data');"
  bootstrap_fixture > "$scratch/bootstrap.log"
  grep -q "0 migrations applied, $count already recorded" "$scratch/bootstrap.log"
  ledger > "$scratch/bootstrap-ledger"
  diff -u "$scratch/first-ledger" "$scratch/bootstrap-ledger"
  [[ "$("${runner[@]}" psql -Atc "SELECT name FROM facai.workspaces WHERE slug = 'bootstrap-fixture';")" == 'Preserved data' ]]
  for role in app pixel webhook sync; do
    [[ "$(printf '%s\n' "$(cat "$scratch/secrets/$role")" |
      "${compose[@]}" exec -T postgres sh -c 'read -r PGPASSWORD; export PGPASSWORD; psql -w -h 127.0.0.1 -U "$1" -d facai -Atc "SELECT current_user"' _ "getrich_mail_$role")" == "getrich_mail_$role" ]]
  done
  "${runner[@]}" psql -q -c "UPDATE facai.schema_migrations SET checksum = repeat('0',64)
    WHERE version = (SELECT min(version) FROM facai.schema_migrations);"
  ledger > "$scratch/edited-ledger"
  if bootstrap_fixture > "$scratch/bootstrap-drift.log" 2>&1; then
    echo 'The Rust bootstrap accepted an incompatible ledger.' >&2
    exit 1
  fi
  grep -q 'Checksum mismatch' "$scratch/bootstrap-drift.log"
  ledger > "$scratch/rejected-ledger"
  diff -u "$scratch/edited-ledger" "$scratch/rejected-ledger"
  "${runner[@]}" psql -q -c "UPDATE facai.schema_migrations SET checksum = '$(head -1 "$scratch/expected" | cut -d'|' -f2)'
    WHERE version = (SELECT min(version) FROM facai.schema_migrations);"
  echo 'Passed: Rust bootstrap adopts the legacy ledger, preserves rows, provisions working SCRAM logins, and rejects drift.'
fi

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

# Verify upgrading from published 0042 baseline to current latest migrations (0043+)
if (( count > 42 )); then
  "${compose[@]}" down --volumes
  "${compose[@]}" up -d --wait --wait-timeout 60 postgres
  upgrade_dir="$scratch/upgrade-0042"
  mkdir -p "$upgrade_dir/scripts" "$upgrade_dir/app/backend/migrations"
  cp "$scratch/scripts/facai-db.sh" "$upgrade_dir/scripts/"
  cp "$scratch/docker-compose.yml" "$upgrade_dir/docker-compose.yml"
  cp "$scratch/fixture.env" "$upgrade_dir/.env"
  for m in "$scratch"/migration-source/00[0-3][0-9]_*.sql "$scratch"/migration-source/004[0-2]_*.sql; do
    [[ -e "$m" ]] && cp "$m" "$upgrade_dir/app/backend/migrations/"
  done
  upgrade_runner=(env FACAI_DEPLOY_DIR="$upgrade_dir" COMPOSE_PROJECT_NAME="$COMPOSE_PROJECT_NAME" bash "$upgrade_dir/scripts/facai-db.sh")
  "${upgrade_runner[@]}" migrate > "$scratch/upgrade-base.log" || { cat "$scratch/upgrade-base.log"; exit 1; }
  if (( count >= 56 )); then
    for m in "$scratch"/migration-source/004[3-9]_*.sql "$scratch"/migration-source/005[0-5]_*.sql; do
      cp "$m" "$upgrade_dir/app/backend/migrations/"
    done
    "${upgrade_runner[@]}" migrate > "$scratch/upgrade-before-mail-redaction.log" || {
      cat "$scratch/upgrade-before-mail-redaction.log"; exit 1;
    }
    # Recreate legacy jobs before 0056 is applied. Never seed customer data.
    "${upgrade_runner[@]}" psql -q <<'SQL'
INSERT INTO facai.background_jobs
  (workspace_id, queue, job_type, subject_ref, dedupe_key, status, payload)
SELECT '00000000-0000-0000-0000-000000000001',
  'mail_send', 'mail.send', 'fixture/legacy-send/' || status,
  'fixture.legacy-send.' || status, status,
  '{"accountId":"fixture","payload":{"body":"fixture envelope"}}'::jsonb
FROM unnest(ARRAY['pending','running','succeeded','failed','blocked','cancelled']) AS status;
INSERT INTO facai.background_jobs
  (workspace_id, queue, job_type, subject_ref, dedupe_key, status, payload)
VALUES ('00000000-0000-0000-0000-000000000001',
  'fixture_other', 'fixture.noop', 'fixture/other', 'fixture.other', 'succeeded',
  '{"payload":{"value":"this job is not mail"}}'::jsonb);
SQL
  fi
  cp "$scratch"/migration-source/*.sql "$upgrade_dir/app/backend/migrations/"
  "${upgrade_runner[@]}" migrate > "$scratch/upgrade-head.log" || { cat "$scratch/upgrade-head.log"; exit 1; }
  "${upgrade_runner[@]}" psql -At -c 'SELECT version, checksum FROM facai.schema_migrations ORDER BY version' > "$scratch/upgrade-versions"
  diff -u "$scratch/expected" "$scratch/upgrade-versions"
  echo "Passed: upgrade from published 0042 baseline to $count migrations matches fresh ledger."
  if (( count >= 56 )); then
    "${upgrade_runner[@]}" psql -q <<'SQL'
DO $fixture$
BEGIN
  IF (SELECT count(*) FROM facai.background_jobs
      WHERE queue = 'mail_send' AND dedupe_key LIKE 'fixture.legacy-send.%'
        AND status IN ('succeeded','failed','blocked','cancelled')
        AND payload = '{"accountId":"fixture"}'::jsonb) <> 4
    OR (SELECT count(*) FROM facai.background_jobs
      WHERE queue = 'mail_send' AND dedupe_key LIKE 'fixture.legacy-send.%'
        AND status IN ('pending','running') AND payload ? 'payload') <> 2
    OR NOT EXISTS (SELECT 1 FROM facai.background_jobs
      WHERE queue = 'fixture_other' AND dedupe_key = 'fixture.other'
        AND payload ? 'payload')
  THEN RAISE EXCEPTION 'mail send payload cleanup did not preserve the intended job boundaries';
  END IF;
END $fixture$;
SQL
    echo 'Passed: legacy terminal mail envelopes are stripped while job identity, active sends and other queues are retained.'
  fi
fi

if [[ -n "$bootstrap_binary" ]]; then
  # Recreate only this explicitly named throwaway project's database, so the
  # Rust bootstrap also gets tested against a genuinely empty PostgreSQL.
  "${compose[@]}" down --volumes
  "${compose[@]}" up -d --wait --wait-timeout 60 postgres
  fixture_bind="$("${compose[@]}" port postgres 5432)"
  [[ "$fixture_bind" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
  fixture_port="${BASH_REMATCH[1]}"
  bootstrap_fixture > "$scratch/fresh-bootstrap.log"
  grep -q "$count migrations applied, 0 already recorded" "$scratch/fresh-bootstrap.log"
  "${runner[@]}" psql -Atc 'SELECT version, checksum FROM facai.schema_migrations ORDER BY version' > "$scratch/fresh-bootstrap-versions"
  diff -u "$scratch/expected" "$scratch/fresh-bootstrap-versions"
  ledger > "$scratch/first-bootstrap-ledger"
  bootstrap_fixture > "$scratch/repeat-bootstrap.log"
  grep -q "0 migrations applied, $count already recorded" "$scratch/repeat-bootstrap.log"
  ledger > "$scratch/repeat-bootstrap-ledger"
  diff -u "$scratch/first-bootstrap-ledger" "$scratch/repeat-bootstrap-ledger"
  echo "Passed: Rust bootstrap applies all $count migrations from an empty database and safely re-runs."
fi
unset test_db_password
