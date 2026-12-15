#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root="$PWD"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
if [[ "${1:-}" == import-mail-bindings ]]; then
  echo 'The Rust production image does not include the legacy Node mailbox importer. Keep the old grants.json private and reconnect each mailbox in Settings → Mail after initializing the database. This command did not read or change either source or database.' >&2
  exit 2
fi
deploy_dir="${FACAI_DEPLOY_DIR:-$root}"
if [[ -z "${FACAI_DEPLOY_DIR:-}" && ! -f "$root/docker-compose.yml" ]]; then
  if [[ -f "$root/dev/docker-compose.yml" ]]; then
    deploy_dir="$root/dev"
  elif [[ -f "$HOME/get/docker-compose.yml" ]]; then
    deploy_dir="$HOME/get"
  fi
fi
env_file="${FACAI_COMPOSE_ENV_FILE:-$deploy_dir/.env}"
if [[ ! -f "$deploy_dir/docker-compose.yml" || ! -f "$env_file" ]]; then
  echo 'Set FACAI_DEPLOY_DIR to the deployment directory containing docker-compose.yml and .env.' >&2
  exit 2
fi
compose=(docker compose --project-directory "$deploy_dir" --env-file "$env_file" -f "$deploy_dir/docker-compose.yml")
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
  for file in "$root"/app/backend/migrations/[0-9]*.sql; do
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
service_secret_file() {
  # Compose otherwise omits secrets used only by inactive profiles. Resolve
  # their paths without starting the optional mail or proxy services.
  "${compose[@]}" --profile '*' config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["secrets"][sys.argv[1]]["file"])' "$1"
}
service_role() {
  local role="$1" secret_name="$2" secret key
  secret=$(service_secret_file "$secret_name")
  if [[ "$secret" != /* || "$secret" == "$root/"* || "$secret" == "$(postgres_secret_file)" ]]; then
    echo 'Set the service database password to a separate private file outside the project.' >&2
    exit 1
  fi
  umask 077
  mkdir -p "$(dirname "$secret")"
  [[ ! -L "$secret" ]] || exit 1
  if [[ ! -e "$secret" ]]; then
    (set -o noclobber; openssl rand -hex 32 > "$secret")
  fi
  chmod 600 "$secret"
  key=$(cat "$secret")
  if [[ ! "$key" =~ ^[a-f0-9]{64}$ ]]; then
    echo 'Invalid mailbox database secret.' >&2
    exit 1
  fi
  {
    printf '%s\n' "SET log_statement = 'none';" "SET log_min_error_statement = 'panic';" "SET password_encryption = 'scram-sha-256';"
    printf "ALTER ROLE %s PASSWORD '%s';\n" "$role" "$key"
  } | sql -q
  echo "$role database role ready."
}
case "${1:-}" in
  up)
    FACAI_PG_SECRET_FILE=$(postgres_secret_file)
    # Only provision a named volume explicitly declared external in this deployment.
    volume=$("${compose[@]}" config --format json | python3 -c '
import json, sys
config = json.load(sys.stdin)
mounts = [m for m in config["services"]["postgres"].get("volumes", [])
          if m["target"] == "/var/lib/postgresql/data"]
if len(mounts) != 1 or mounts[0]["type"] not in ("bind", "volume"):
    sys.exit("Expected one persistent PostgreSQL data mount.")
mount = mounts[0]
if mount["type"] == "volume":
    volume = config.get("volumes", {}).get(mount["source"], {})
    if volume.get("external"):
        print(volume["name"])
')
    if [[ ! -s "$FACAI_PG_SECRET_FILE" ]]; then
      if [[ -z "$volume" ]] || docker volume inspect "$volume" >/dev/null 2>&1; then
        echo 'PostgreSQL requires its configured secret file; not replacing it.' >&2
        exit 1
      fi
      umask 077
      mkdir -p "$(dirname "$FACAI_PG_SECRET_FILE")"
      (set -o noclobber; openssl rand -hex 32 > "$FACAI_PG_SECRET_FILE")
    fi
    if [[ -n "$volume" ]] && ! docker volume inspect "$volume" >/dev/null 2>&1; then
      docker volume create "$volume" >/dev/null
    fi
    "${compose[@]}" up -d --wait --wait-timeout 90 postgres
    migrate
    ;;
  migrate) migrate ;;
  mail-role) service_role getrich_mail_app mail_db_password ;;
  pixel-role) service_role getrich_mail_pixel pixel_db_password ;;
  webhook-roles)
    webhook_secret=$(service_secret_file webhook_db_password)
    sync_secret=$(service_secret_file sync_db_password)
    mailbox_secret=$(service_secret_file mail_db_password)
    if [[ "$webhook_secret" == "$sync_secret" || "$webhook_secret" == "$mailbox_secret" || "$sync_secret" == "$mailbox_secret" ]]; then
      echo 'Use distinct private files for ingress, sync worker and mailbox database roles.' >&2
      exit 1
    fi
    service_role getrich_mail_webhook webhook_db_password
    service_role getrich_mail_sync sync_db_password
    ;;
  status) "${compose[@]}" ps postgres ;;
  psql) shift; sql "$@" ;;
  backup) "${compose[@]}" exec -T postgres pg_dump -Fc --no-owner -U facai_owner -d facai ;;
  *) echo 'Usage: scripts/facai-db.sh {up|migrate|mail-role|pixel-role|webhook-roles|status|psql|backup}' >&2; exit 2 ;;
esac
