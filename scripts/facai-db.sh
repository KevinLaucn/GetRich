#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root="$PWD"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
env_file="${FACAI_COMPOSE_ENV_FILE:-$root/.env}"
compose=(docker compose --env-file "$env_file" -f "$root/docker-compose.yml")
# Resolve the PostgreSQL secret source through Compose, without printing any key.
postgres_secret_file() {
  "${compose[@]}" config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["secrets"]["facai_pg_password"]["file"])'
}
sql() { "${compose[@]}" exec -T postgres psql -X -v ON_ERROR_STOP=1 -U facai_owner -d facai "$@"; }
migrate() {
  sql -q <<'SQL'
BEGIN;
SELECT pg_advisory_xact_lock(8710364851);
CREATE SCHEMA IF NOT EXISTS facai;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE TABLE IF NOT EXISTS facai.schema_migrations (
  version text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
SQL
  for file in "$root"/backend/migrations/[0-9]*.sql; do
    version=$(basename "$file")
    checksum=$(shasum -a 256 "$file" | cut -d' ' -f1)
    {
      cat <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(8710364851);
SELECT EXISTS (SELECT FROM facai.schema_migrations WHERE version = :'version') AS applied,
       EXISTS (SELECT FROM facai.schema_migrations WHERE version = :'version' AND checksum <> :'checksum') AS changed
\gset
\if :changed
  \echo 'Checksum mismatch; use a new numbered migration:' :version
  SELECT 1/0;
\endif
\if :applied
  \echo 'Already applied:' :version
\else
SQL
      cat "$file"
      cat <<'SQL'
  INSERT INTO facai.schema_migrations(version,checksum) VALUES (:'version',:'checksum');
  \echo 'Applied:' :version
\endif
COMMIT;
SQL
    } | sql -q -v "version=$version" -v "checksum=$checksum"
  done
}
case "${1:-}" in
  up)
    FACAI_PG_SECRET_FILE=$(postgres_secret_file)
    if [[ ! -s "$FACAI_PG_SECRET_FILE" ]]; then
      if docker volume inspect facai-db_pgdata >/dev/null 2>&1; then
        echo 'Existing data volume requires its original PostgreSQL secret file.' >&2
        exit 1
      fi
      umask 077
      mkdir -p "$(dirname "$FACAI_PG_SECRET_FILE")"
      (set -o noclobber; openssl rand -hex 32 > "$FACAI_PG_SECRET_FILE")
    fi
    docker volume inspect facai-db_pgdata >/dev/null 2>&1 || docker volume create facai-db_pgdata >/dev/null
    "${compose[@]}" up -d --wait --wait-timeout 90 postgres
    migrate
    ;;
  migrate) migrate ;;
  status) "${compose[@]}" ps postgres ;;
  psql) shift; sql "$@" ;;
  backup) "${compose[@]}" exec -T postgres pg_dump -Fc --no-owner -U facai_owner -d facai ;;
  *) echo 'Usage: scripts/facai-db.sh {up|migrate|status|psql|backup}' >&2; exit 2 ;;
esac
