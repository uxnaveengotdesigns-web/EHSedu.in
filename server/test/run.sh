#!/usr/bin/env bash
# Starts the server on a throwaway database and tests it. Same settings as db/tests/run.sh, over TCP.
set -euo pipefail
cd "$(dirname "$0")/.."
DB=ehs_server_test_$$ PORT=${SERVER_PORT:-8799}
export DATABASE_URL="postgres://${PGUSER:-postgres}:${PGPASSWORD:-x}@${PGHOST:-localhost}:${PGPORT:-5432}/$DB"
createdb "$DB"
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null; wait "${PID:-}" 2>/dev/null || true; dropdb --if-exists --force "$DB"; }
trap cleanup EXIT
bash ../db/migrate.sh
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB="$DATABASE_URL" WRANGLER_SEND_METRICS=false
node_modules/.bin/wrangler dev --port "$PORT" --var LOGIN_SECRET:test-secret --var SHOW_CODES:yes >"/tmp/$DB.log" 2>&1 & PID=$!
export BASE="http://localhost:$PORT"
for _ in $(seq 60); do curl -fs "$BASE/api/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fs "$BASE/api/health" >/dev/null || { cat "/tmp/$DB.log"; exit 1; }
node --test test/server.test.mjs
