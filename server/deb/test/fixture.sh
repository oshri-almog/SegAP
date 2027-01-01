#!/bin/bash
# An old server's data as Docker's database image makes it (segap is a superuser there, PostGIS is newer, and there is the
# extension timescaledb_toolkit). In two steps, as that image has no node:
#
#   node fixture.mjs <folder>                                 made-up keys and values encrypted with them
#   fixture.sh <folder>   in timescale/timescaledb-ha:pg17    the database, its dump and the rest of export.sh's file
set -eu
[ -e /.dockerenv ] || { echo "only in a throw-away container" >&2; exit 1; }
OUT=$1
MIGRATIONS=$(cd "$(dirname "$0")/../../api/migrations" && pwd)
export PGDATA=/tmp/data PGHOST=/tmp PGPORT=5999 PGUSER=segap PGDATABASE=segap
initdb -U segap >/dev/null
pg_ctl -w -o "-k /tmp -p 5999 -c listen_addresses= -c shared_preload_libraries=timescaledb -c timescaledb.telemetry_level=off" start >/dev/null
createdb segap
Q="psql -XqAt -v ON_ERROR_STOP=1"
$Q -c "create extension if not exists timescaledb" -c "create extension if not exists timescaledb_toolkit" -c "create extension if not exists postgis" 2>/dev/null
$Q -c "create table schema_migrations (name text primary key, applied_at timestamptz not null default now())"
for f in "$MIGRATIONS"/*.sql; do
	if head -n 1 "$f" | grep -q no-transaction; then $Q -f "$f"; else $Q -1 -f "$f"; fi >/dev/null
	$Q -c "insert into schema_migrations (name) values ('${f##*/}')"
done
$Q -f "$OUT/values.sql"
$Q <<'END' >/dev/null
insert into devices (name, token_hash) select 'made-up ' || n, decode(md5(n::text), 'hex') from generate_series(1, 20) n;
insert into phone_samples (time, device_id) select now() - n * interval '5 minutes', d.id from devices d, generate_series(1, 4000) n;
select compress_chunk(c) from show_chunks('phone_samples', older_than => interval '2 days') c;
END
$Q -c "call refresh_continuous_aggregate('phone_5m', null, null)"
$Q -c "select format('select %L || e''\\t'' || count(*) from public.%I;', c.relname, c.relname) from pg_class c where relnamespace = 'public'::regnamespace and relkind = 'r' and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e') order by 1" | $Q >"$OUT/counts.tsv"
pg_dump -Fc 2>/dev/null >"$OUT/segap.dump"
v() { $Q -c "select extversion from pg_extension where extname = '$1'"; }
printf 'format=1\nkind=rehearsal\ncreated=2027-01-01T00:00:00Z\npostgresql=%s\ntimescaledb=%s\npostgis=%s\nowner=segap\nmigration=%s\n' \
	"$($Q -c 'show server_version')" "$(v timescaledb)" "$(v postgis)" "$($Q -c 'select max(name) from schema_migrations')" >"$OUT/manifest"
printf 'MGMT_PUBLIC_URL=https://old-server.example.ts.net\nMGMT_SERVER_NAME=Old server\nMGMT_LOG_LEVEL=info\n' >"$OUT/server.env"
pg_ctl -m fast stop >/dev/null
cat "$OUT/manifest"; ls -l "$OUT"
