#!/usr/bin/env bash
# Starts the server on a throwaway database and tests it. Same settings as db/tests/run.sh, over TCP.
set -euo pipefail
cd "$(dirname "$0")/.."
DB=ehs_server_test_$$ PORT=${SERVER_PORT:-8799}
export DATABASE_URL="postgres://${PGUSER:-postgres}:${PGPASSWORD:-x}@${PGHOST:-localhost}:${PGPORT:-5432}/$DB"
createdb "$DB"
cleanup() { kill ${PID:-} ${PID2:-} ${PID3:-} 2>/dev/null; wait 2>/dev/null || true; dropdb --if-exists --force "$DB"; }
trap cleanup EXIT
bash ../db/migrate.sh
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB="$DATABASE_URL" WRANGLER_SEND_METRICS=false
node_modules/.bin/wrangler dev --port "$PORT" --inspector-port 0 --var LOGIN_SECRET:test-secret --var SHOW_CODES:yes >"/tmp/$DB.log" 2>&1 & PID=$!
export BASE="http://localhost:$PORT" MAIL_BASE="http://localhost:$((PORT + 1))" MAIL_PORT=$((PORT + 2))
node_modules/.bin/wrangler dev --port "$((PORT + 1))" --inspector-port 0 --var LOGIN_SECRET:test-secret --var MAIL_USER:sender@x.test --var "MAIL_PASSWORD:abcd efgh" --var "MAIL_HOST:localhost:$MAIL_PORT" >"/tmp/$DB.mail.log" 2>&1 & PID2=$!
export PAY_BASE="http://localhost:$((PORT + 3))" PAY_PORT=$((PORT + 4)) PAY_MAIL_PORT=$((PORT + 5))
node_modules/.bin/wrangler dev --port "$((PORT + 3))" --inspector-port 0 --test-scheduled --var MAIL_USER:sender@x.test --var MAIL_PASSWORD:abcd --var "MAIL_HOST:localhost:$PAY_MAIL_PORT" --var SHOW_CODES:yes --var SITE:https://site.test --var LOGIN_SECRET:test-secret --var RAZORPAY_KEY_ID:rzp_test_abc --var RAZORPAY_KEY_SECRET:key-secret --var RAZORPAY_WEBHOOK_SECRET:hook-secret --var "RAZORPAY_API:http://localhost:$PAY_PORT" >"/tmp/$DB.pay.log" 2>&1 & PID3=$!
for _ in $(seq 60); do curl -fs "$BASE/api/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fs "$BASE/api/health" >/dev/null || { cat "/tmp/$DB.log"; exit 1; }
for _ in $(seq 60); do curl -fs "$MAIL_BASE/api/health" >/dev/null 2>&1 && break; sleep 1; done
for _ in $(seq 60); do curl -fs "$PAY_BASE/api/health" >/dev/null 2>&1 && break; sleep 1; done
node --test test/*.test.mjs
