#!/usr/bin/env bash
# Both suites allocate independent clusters, roles, scratch paths and loopback ports.
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --locked --bin getrich-bootstrap
target=$(cargo metadata --locked --no-deps --format-version 1 |
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).target_directory')

bash scripts/check-db-migrations.sh "$target/debug/getrich-bootstrap" &
migrations=$!
bash app/backend/tests/run-rust-postgres.sh &
regressions=$!
trap 'kill "$migrations" "$regressions" 2>/dev/null || true; wait; exit 130' INT TERM

# Reap both children even on failure so each suite can clean up its own containers.
result=0
wait "$migrations" || { echo "Migration and bootstrap checks failed" >&2; result=1; }
wait "$regressions" || { echo "PostgreSQL integration tests failed" >&2; result=1; }
exit "$result"
