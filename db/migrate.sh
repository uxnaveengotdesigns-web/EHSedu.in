#!/usr/bin/env bash
# Applies new migrations, in order, once each. Needs DATABASE_URL, or the PG* settings.
set -euo pipefail
cd "$(dirname "$0")"
q() { psql "${DATABASE_URL:-}" -X -q -At -v ON_ERROR_STOP=1 "$@"; }
q -c "set client_min_messages = warning; create schema if not exists private; create table if not exists private.migrations (name text primary key, applied_at timestamptz not null default now())"
for f in migrations/*.sql; do
  name=$(basename "$f")
  [ -n "$(q -c "select 1 from private.migrations where name = '$name'")" ] && continue
  q -1 -f "$f" -c "insert into private.migrations (name) values ('$name')"
  echo "applied $name"
done
echo "database is up to date"
