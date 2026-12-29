#!/usr/bin/env bash
# Builds a throwaway database, applies every migration and tests the rulebook.
# Uses the usual PGHOST, PGPORT, PGUSER, PGPASSWORD settings.
set -euo pipefail
cd "$(dirname "$0")/.."
DB=ehs_test_$$
ADMIN=${PGUSER:-postgres} ADMIN_PW=${PGPASSWORD:-}
# Like Neon: the owner can create roles but is not a superuser.
psql -X -q -d postgres -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'ehs_owner') then create role ehs_owner login createrole bypassrls password 'test'; end if; end \$\$"
createdb -O ehs_owner "$DB"
export PGUSER=ehs_owner PGPASSWORD=test
trap 'PGUSER=$ADMIN PGPASSWORD=$ADMIN_PW dropdb --if-exists --force "$DB"' EXIT
q() { psql -X -q -v ON_ERROR_STOP=1 -d "$DB" "$@"; }
PGDATABASE=$DB bash migrate.sh
[ "$(PGDATABASE=$DB bash migrate.sh)" = "database is up to date" ] || { echo "FAILED: migrations ran twice"; exit 1; }
q -At -f tests/flows.sql 2>&1 | sed -E 's/^psql:[^ ]+ NOTICE:  //' | grep -v '^$'

echo '--- rush: 120 people, 50 seats, all at once'
q <<'SQL'
update public.sessions set status = 'cancelled';
insert into public.batches (course_id, name, enrol_closes_at, status) select id, 'RUSH', now() + interval '5 days', 'open' from public.courses where kind = 'course';
SQL
seq 120 | xargs -P 24 -I{} psql -X -q -At -d "$DB" -c "select t.buy('RUSH', 'rush{}@x.test')" >/tmp/$DB.out 2>/tmp/$DB.err || true
sold=$(q -At -c "select count(*) from public.seats where batch_id = t.batch('RUSH')")
refused=$(grep -c batch_full /tmp/$DB.err || true)
gaps=$(q -At -c "select max(receipt_number) - count(receipt_number) from public.payments")
rm -f /tmp/$DB.out /tmp/$DB.err
[ "$sold" = 50 ] && [ "$refused" = 70 ] && [ "$gaps" = 0 ] || { echo "FAILED: sold $sold, refused $refused, receipt gaps $gaps"; exit 1; }
echo "ok   50 sold, 70 refused, no gaps in receipt numbers"
echo 'ALL PASSED'
