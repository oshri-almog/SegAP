#!/usr/bin/env bash
# Test of export.sh against a Docker project of its own, mgmtdeb-old (test-compose.yml: a real database with simulated
# data, the real server, a real tailscaled that is never logged in). It never looks at any other project.
#
#   docker build -t mgmtdeb-old:test ../..
#   bash test.sh
set -euo pipefail
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
HERE=$(cd "$(dirname "$0")" && pwd)
command -v cygpath >/dev/null && HERE=$(cygpath -m "$HERE")
P=mgmtdeb-old
# made up for this test, and only in this project's containers
TEST_SECRET_KEY=$(head -c 32 /dev/urandom | base64) && export TEST_SECRET_KEY
compose() { docker compose -p $P -f "$HERE/test-compose.yml" "$@"; }
state() { docker inspect --format '{{.State.Running}}' "$P-$1-1" | tr -d '\r'; }
W=$(mktemp -d)
ok() { echo "ok: $*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
cleanup() {
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf -- "$W"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
started() {
  for _ in $(seq 90); do
    docker exec "$P-server-1" wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1 && return
    sleep 2
  done
  docker logs "$P-server-1" 2>&1 | tail -n 20 >&2
  fail "the test server didn't start"
}
q() { docker exec -i "$P-db-1" psql -XqAt -U segap -d "${1:-segap}" | tr -d '\r'; }
field() { sed -n "s/^$1=//p" "$W/$2/manifest"; }
unpack() { mkdir "$W/$2" && tar -C "$W/$2" -xf "$1"; }

compose up -d >/dev/null 2>&1 || fail "the test project didn't start"
started
q <<'SQL'
insert into users (username, display_name, password_hash, role)
  select 'user' || i, 'User ' || i, 'not-a-hash', 'viewer' from generate_series(1, 40) i;
insert into audit_log (action, summary) select 'test', 'entry ' || i from generate_series(1, 5000) i;
SQL
q >/dev/null <<'SQL'
insert into devices (name, token_hash) select 'Simulated ' || i, sha256(i::text::bytea) from generate_series(1, 5) i;
insert into phone_samples (device_id, time) select d.id, now() - s * interval '1 minute' from devices d, generate_series(1, 2000) s;
SQL

# ---------------------------------------------------------------- refusals
! bash "$HERE/export.sh" --project $P 2>"$W/e" || fail "ran without --rehearsal or --final"
! bash "$HERE/export.sh" --rehearsal --project mgmtdeb-none 2>"$W/e" || fail "ran without a server"
grep -q 'no container for the service' "$W/e" || fail "no reason for the missing server"
! bash "$HERE/export.sh" --final --project $P -o "$W/no.tar" </dev/null 2>"$W/e" || fail "stopped the server without a question"
[ "$(state server)" = true ] && [ ! -e "$W/no.tar" ] || fail "a refused --final changed something"
ok "refusals"

# ---------------------------------------------------------------- rehearsal, while the server writes
(while :; do echo "insert into audit_log (action, summary) values ('test', 'meanwhile');" | q || break; done) 2>/dev/null &
writer=$!
bash "$HERE/export.sh" --rehearsal --project $P -o "$W/r.tar" 2>"$W/out" || { cat "$W/out"; kill $writer; fail "--rehearsal"; }
kill $writer 2>/dev/null; wait $writer 2>/dev/null || true
for c in db server tshelper tailscale; do [ "$(state $c)" = true ] || fail "--rehearsal stopped $c"; done
unpack "$W/r.tar" r
[ "$(tar -tf "$W/r.tar" | tr '\n' ' ')" = 'manifest server.env secret.env counts.tsv segap.dump ' ] || fail "members of the rehearsal file"
[ "$(field format r)$(field kind r)$(field owner r)" = 1rehearsalsegap ] || fail "manifest"
for f in server.env secret.env counts.tsv segap.dump; do
  [ "$(field "sha256.$f" r)" = "$(sha256sum <"$W/r/$f" | cut -d' ' -f1)" ] || fail "checksum of $f"
done
[ "$(sed -n 's/^MGMT_SECRET_KEY=//p' "$W/r/secret.env")" = "$TEST_SECRET_KEY" ] || fail "the key in the file"
[ "$(sed -n 's/^MGMT_PUBLIC_URL=//p' "$W/r/server.env")" = https://segap-mgmt.example.ts.net ] || fail "the address in the file"
! grep -q "$TEST_SECRET_KEY" "$W/out" || fail "the key was printed"
tar -tvf "$W/r.tar" | grep -qv '^-rw------- 0/0 ' && fail "names or rights of this computer in the file"
if command -v icacls.exe >/dev/null; then
  [ "$(icacls.exe "$(cygpath -w "$W/r.tar")" | grep -c ':(')" -eq 1 ] || fail "others may read the file"
else
  [ "$(stat -c %a "$W/r.tar")" = 600 ] || fail "others may read the file"
fi
ok "rehearsal: the server ran on, the file is complete and private"

# ---------------------------------------------------------------- the dump comes back, with the counts of its moment
docker exec -i "$P-db-1" sh -c 'cat >/tmp/r.dump' <"$W/r/segap.dump"
q >/dev/null <<SQL
create database back owner segap;
\c back
create extension if not exists timescaledb version '$(field timescaledb r)';
create extension postgis;
select timescaledb_pre_restore();
SQL
docker exec "$P-db-1" sh -c "pg_restore -l /tmp/r.dump | grep -viE 'EXTENSION|toolkit' >/tmp/list && pg_restore -U segap -d back -L /tmp/list /tmp/r.dump" 2>"$W/e" ||
  { cat "$W/e"; fail "the dump didn't restore cleanly"; }
echo 'select timescaledb_post_restore();' | q back >/dev/null
sed "s/^\([a-z0-9_]*\)\t.*/select E'\1\\\\t' || count(*) from public.\1;/" "$W/r/counts.tsv" | q back >"$W/back.tsv"
diff "$W/r/counts.tsv" "$W/back.tsv" >&2 || fail "the restored tables have other numbers of rows"
[ "$(awk -F'\t' '$1 == "phone_samples" { print $2 }' "$W/r/counts.tsv")" = 10000 ] || fail "the hypertable's rows"
ok "restored: $(wc -l <"$W/r/counts.tsv") tables with the same number of rows"

# ---------------------------------------------------------------- --final
# a tailscaled that was never logged in: refused, and everything that was stopped runs again
! bash "$HERE/export.sh" --final --yes --project $P -o "$W/f.tar" 2>"$W/out" || fail "took a Tailscale that isn't logged in"
grep -q "isn't logged in" "$W/out" || { cat "$W/out"; fail "no reason for the refused state"; }
[ ! -e "$W/f.tar" ] || fail "a half finished file was left"
for c in db server tshelper tailscale; do [ "$(state $c)" = true ] || fail "$c wasn't started again"; done
ok "a failed --final starts the server again and leaves no file"

# cut off while it stops the server, and later
for s in "INT 2" "INT 6" "TERM 4"; do
  # shellcheck disable=SC2086
  ! timeout -s $s bash "$HERE/export.sh" --final --yes --project $P -o "$W/i.tar" 2>"$W/out" || fail "an interrupted --final ended well"
  [ ! -e "$W/i.tar" ] || fail "an interrupted --final left a file"
  for c in db server tshelper tailscale; do [ "$(state $c)" = true ] || { cat "$W/out"; fail "interrupted ($s): $c wasn't started again"; }; done
done
ok "an interrupted --final does the same"

started
# the names that a login leaves in the state file, with made-up values
docker exec "$P-tailscale-1" sh -c 'echo "{\"_machinekey\":\"bWFkZS11cA==\",\"_current-profile\":\"bWFkZS11cA==\"}" >/var/lib/tailscale/tailscaled.state'
docker exec "$P-tailscale-1" cat /var/lib/tailscale/tailscaled.state >"$W/before"
bash "$HERE/export.sh" --final --yes --project $P -o - 2>"$W/out" >"$W/f.tar" || { cat "$W/out"; fail "--final"; }
for c in server tshelper tailscale; do [ "$(state $c)" = false ] || fail "--final left $c running"; done
[ "$(state db)" = true ] || fail "--final stopped the database"
unpack "$W/f.tar" f
[ "$(field kind f)" = final ] && grep -q '"_current-profile"' "$W/f/tailscaled.state" || fail "the Tailscale state in the file"
grep -q '"_machinekey"' "$W/f/tailscaled.state" && cmp -s "$W/before" "$W/f/tailscaled.state" || fail "the Tailscale state changed on the way"
grep -q "docker compose -p $P start tailscale tshelper server" "$W/out" || fail "--final doesn't say how to go back"
n=$(echo 'select count(*) from audit_log' | q)
[ "$(awk -F'\t' '$1 == "audit_log" { print $2 }' "$W/f/counts.tsv")" = "$n" ] || fail "--final missed rows"
ok "--final: stopped, streamed, with the Tailscale state"

docker compose -p $P start tailscale tshelper server >/dev/null 2>&1 || fail "the way back"
started
ok "the way back: the server runs again"
[ -z "$(find "$HOME" "$W" -maxdepth 1 -name '.segap-mgmt-move.*')" ] || fail "a private folder was left behind"
echo "all tests passed"
