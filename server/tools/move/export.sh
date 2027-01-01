#!/usr/bin/env bash
# export.sh: packs the management server of this PC (the Docker installation) into one file for a board, where
# "sudo segap-mgmt import FILE" unpacks it. Runs in Git Bash on Windows and on Linux. README.md beside it has the
# steps and what the file contains.
#
#   bash export.sh --rehearsal    the running server is only read and runs on; the file has no Tailscale state
#   bash export.sh --final        stops server, tshelper and tailscale first; the file has their Tailscale state, so the
#                                 board becomes the same machine with the same address
#
#   -o FILE | -                   where to write (default: a new file in your home folder); -: to standard output
#   --project NAME                the Docker project (default: segap-mgmt)
#   --yes                         don't ask before --final stops the server
#
# It never removes anything: no container, no volume. If it fails or is interrupted, it starts again what it stopped.
# The file holds the database and the secret keys: only you may read it, and it must be deleted after the move.
set -euo pipefail
umask 077
# Git Bash would turn /var/lib/... into C:/Program Files/Git/var/lib/... for docker.exe
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

KIND='' OUT='' PROJECT=segap-mgmt YES=0
STATE_DIR=/var/lib/tailscale

say() { printf '%s\n' "$*" >&2; }
die() { say "export.sh: $*"; exit 1; }
usage() { sed -n '2,17s/^# \{0,1\}//p' "$0" >&2; }

while [ $# -gt 0 ]; do
  case $1 in
    --rehearsal | --final)
      [ -z "$KIND" ] || die "choose one of --rehearsal and --final"
      KIND=${1#--} ;;
    -o | --output) [ $# -ge 2 ] || die "$1 needs a file name"; OUT=$2; shift ;;
    -p | --project) [ $# -ge 2 ] || die "$1 needs a name"; PROJECT=$2; shift ;;
    -y | --yes) YES=1 ;;
    -h | --help) usage; exit 0 ;;
    *) usage; die "unknown option: $1" ;;
  esac
  shift
done
[ -n "$KIND" ] || { usage; die "choose --rehearsal or --final"; }
[[ $PROJECT =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "not a Docker project name: $PROJECT"

for c in docker tar sha256sum base64 mktemp; do command -v "$c" >/dev/null || die "$c is missing on this computer"; done
docker info >/dev/null 2>&1 || die "Docker isn't running: start it and try again"

# ---------------------------------------------------------------- what is there

# The container of a service, running or not. Found by Compose's labels, so neither the folder nor .env matters.
container() {
  local ids
  ids=$(docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$1" \
    --filter 'label=com.docker.compose.oneoff=False' | tr -d '\r')
  [ -n "$ids" ] || die "no container for the service $1 in the Docker project $PROJECT (docker compose ls -a shows the projects)"
  [ "$(printf '%s\n' "$ids" | wc -l)" -eq 1 ] || die "more than one container for the service $1 in the Docker project $PROJECT"
  printf '%s' "$ids"
}
running() { [ "$(docker inspect --format '{{.State.Running}}' "$1" | tr -d '\r')" = true ]; }
# One setting of a container, as it was started with (also of a stopped one)
setting() { docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" | tr -d '\r' | sed -n "s/^$2=//p"; }

DB=$(container db) SERVER=$(container server)
if [ "$KIND" = final ]; then TSHELPER=$(container tshelper) TAILSCALE=$(container tailscale); fi
running "$DB" || die "the database isn't running: docker compose -p $PROJECT start db, then try again"

# psql and pg_dump of the database container. Its own settings name the user and the database; nothing secret is in the command.
in_db() { docker exec -i "$DB" sh -c 'export PGUSER="$POSTGRES_USER" PGDATABASE="$POSTGRES_DB" PGPASSWORD="$POSTGRES_PASSWORD"; '"$1"; }
ask_db() { in_db 'psql -XqAt -v ON_ERROR_STOP=1' <<<"$1" | tr -d '\r'; }

VERSIONS=$(ask_db "select current_setting('server_version'), (select extversion from pg_extension where extname = 'timescaledb'),
  (select extversion from pg_extension where extname = 'postgis'), pg_get_userbyid(datdba), (select max(name) from schema_migrations),
  pg_database_size(datname) from pg_database where datname = current_database()") || die "the database didn't answer"
IFS='|' read -r PG TSDB GIS OWNER MIGRATION SIZE <<<"$VERSIONS"
[ -n "$TSDB" ] || die "the database has no TimescaleDB: this isn't a SegAP management server"
[ "$OWNER" = segap ] || die "the database belongs to \"$OWNER\", not to \"segap\": TimescaleDB could not be restored on the board"

KEY=$(setting "$SERVER" MGMT_SECRET_KEY) OLD_KEYS=$(setting "$SERVER" MGMT_SECRET_KEYS_OLD)
[ "$(printf '%s' "$KEY" | base64 -d 2>/dev/null | wc -c)" -eq 32 ] || die "the server container has no usable MGMT_SECRET_KEY"

# ---------------------------------------------------------------- the file's place

# Windows has no umask: takes away the rights that the folder above passes on to $1, and leaves only this user's ($2).
only_mine() {
  command -v icacls.exe >/dev/null && command -v cygpath >/dev/null || return 0
  local system sid
  system=$(cygpath -S)
  # Windows' own whoami: Git Bash has another one, which knows no /user
  sid=$("$system/whoami.exe" /user /fo csv /nh | tr -d '\r"' | sed 's/.*,//')
  [[ $sid == S-1-* ]] || return 1
  "$system/icacls.exe" "$(cygpath -w "$1")" /inheritance:r /grant:r "*$sid:$2" >/dev/null
}

if [ "$OUT" = - ]; then
  [ ! -t 1 ] || die "-o - writes the file to standard output: send it on to a program, e.g. ... | ssh BOARD sudo segap-mgmt import -"
  TMP=$(mktemp -d)
else
  [ -n "$OUT" ] || OUT="$HOME/segap-mgmt-move-$KIND-$(date +%Y%m%d-%H%M%S).tar"
  [ ! -e "$OUT" ] || die "$OUT is already there"
  [ -d "$(dirname "$OUT")" ] || die "no such folder: $(dirname "$OUT")"
  TMP=$(mktemp -d "$(dirname "$OUT")/.segap-mgmt-move.XXXXXX")
fi
only_mine "$TMP" '(OI)(CI)F' || { rmdir "$TMP"; die "could not make the folder $TMP private"; }

STOPPED=() COMPLETE=0
finish() {
  local rc=$?
  trap - EXIT
  trap '' INT TERM HUP
  rm -rf -- "$TMP"
  if [ "$COMPLETE" = 0 ]; then
    [ "$OUT" = - ] || rm -f -- "$OUT"
    if [ ${#STOPPED[@]} -gt 0 ]; then
      say "Not finished: starting the server here again."
      # tailscale first, as it was stopped last
      local i
      for ((i = ${#STOPPED[@]} - 1; i >= 0; i--)); do
        docker start "${STOPPED[i]}" >/dev/null || say "Could not start it: run docker compose -p $PROJECT start tailscale tshelper server"
      done
    fi
    [ "$rc" -ne 0 ] || rc=1
  fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

say "Docker project $PROJECT: PostgreSQL $PG, TimescaleDB $TSDB, PostGIS $GIS, $((SIZE / 1048576)) MB."
say "The board needs a package that contains TimescaleDB $TSDB: that version or a newer one. This finds it there:"
say "  ls /usr/share/postgresql/17/extension/timescaledb--$TSDB.sql"

# ---------------------------------------------------------------- --final: nothing may change any more

if [ "$KIND" = final ]; then
  say ""
  say "This stops the management server on this PC. Phones, routers and browsers don't reach it until the board runs it."
  say "Nothing is deleted here, and until you start it on the board you can go back at any time."
  if [ "$YES" = 0 ]; then
    [ -t 0 ] || die "nobody to ask: add --yes to stop the server without a question"
    read -r -p "Stop it now? Type yes: " answer >&2
    [ "$answer" = yes ] || die "nothing was changed"
  fi
  for c in "$SERVER" "$TSHELPER" "$TAILSCALE"; do
    running "$c" || continue
    STOPPED+=("$c")
    docker stop "$c" >/dev/null
  done
  for c in "$SERVER" "$TSHELPER" "$TAILSCALE"; do ! running "$c" || die "a container is running again: something else started it"; done
  say "Stopped: server, tshelper, tailscale."
fi

# ---------------------------------------------------------------- the database

# One transaction counts the rows, and pg_dump sees the same moment through its snapshot: so the counts are those of the
# dump, also while the server runs. The dump comes on standard output, the counts on the error output as "rows<TAB>table<TAB>n".
say "Reading the database ..."
if ! in_db 'psql -XqAt -v ON_ERROR_STOP=1' >"$TMP/segap.dump" 2>"$TMP/log" <<'SQL'; then
begin isolation level repeatable read read only;
select pg_export_snapshot() as snapshot \gset
\setenv SEGAP_SNAPSHOT :snapshot
\o | cat >&2
select format('select E''rows\t'' || %L || E''\t'' || count(*) from public.%I', c.relname, c.relname)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
   and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
 order by c.relname \gexec
\o
\! pg_dump -Fc --snapshot="$SEGAP_SNAPSHOT" && echo 'dump finished' >&2
commit;
SQL
  grep -v '^rows	' "$TMP/log" >&2 || true
  die "the database could not be read"
fi
tr -d '\r' <"$TMP/log" >"$TMP/log2"
grep -qx 'dump finished' "$TMP/log2" || { grep -v '^rows	' "$TMP/log2" >&2; die "pg_dump failed"; }
sed -n 's/^rows	//p' "$TMP/log2" >"$TMP/counts.tsv"
[ -s "$TMP/counts.tsv" ] || die "no tables were found"
in_db 'pg_restore -l' <"$TMP/segap.dump" >"$TMP/list" || die "the dump can't be read back"
grep -q ' TABLE public users ' "$TMP/list" || die "the dump has no data of the server"

# ---------------------------------------------------------------- the rest

{
  printf 'MGMT_SECRET_KEY=%s\n' "$KEY"
  printf 'MGMT_SECRET_KEYS_OLD=%s\n' "$OLD_KEYS"
} >"$TMP/secret.env"
for k in MGMT_PUBLIC_URL MGMT_SERVER_NAME MGMT_LOG_LEVEL; do printf '%s=%s\n' "$k" "$(setting "$SERVER" "$k")"; done >"$TMP/server.env"

FILES=(manifest server.env secret.env counts.tsv segap.dump)
if [ "$KIND" = final ]; then
  # only this file: the rest of the folder are certificates and logs that tailscaled makes again
  docker cp "$TAILSCALE:$STATE_DIR/tailscaled.state" - | tar -xOf - tailscaled.state >"$TMP/tailscaled.state" ||
    die "the Tailscale state could not be read"
  # tailscaled's keys by name; one that ties its state to this PC (a TPM) has none that can be read
  grep -q '"_machinekey"' "$TMP/tailscaled.state" && grep -q '"_current-profile"' "$TMP/tailscaled.state" ||
    die "Tailscale isn't logged in on this PC, or its state can't be used on another computer. Log in first, or use --rehearsal"
  FILES+=(tailscaled.state)
fi

{
  echo format=1
  echo "kind=$KIND"
  echo "created=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "postgresql=$PG"
  echo "timescaledb=$TSDB"
  echo "postgis=$GIS"
  echo "owner=$OWNER"
  echo "migration=$MIGRATION"
  for f in "${FILES[@]:1}"; do echo "sha256.$f=$(sha256sum <"$TMP/$f" | cut -d' ' -f1)"; done
} >"$TMP/manifest"

# names of this PC's user don't go into the file
pack() { tar -C "$TMP" --format=ustar --owner=0 --group=0 --numeric-owner --mode=0600 -cf - "${FILES[@]}"; }
if [ "$OUT" = - ]; then
  pack
  WHERE='The file went to standard output.'
else
  # written into the private folder and then moved, so it is never there half finished or open to others
  pack >"$TMP/move.tar"
  mv -- "$TMP/move.tar" "$OUT"
  only_mine "$OUT" F || die "could not make $OUT private"
  WHERE="Written: $OUT ($(($(wc -c <"$OUT") / 1048576)) MB)"
fi
COMPLETE=1

say ""
say "$WHERE"
say "It holds the whole database and the secret keys of the server. Give it to nobody. The import deletes it on the board when it has worked; here you delete it."
if [ "$OUT" != - ]; then
  say ""
  say "Next:"
  say "  1. Copy it to the board:   scp \"$OUT\" USER@BOARD:"
  say "  2. On the board:           sudo segap-mgmt import $(basename "$OUT")"
  say "  3. Delete it here:         rm \"$OUT\""
fi
if [ "$KIND" = final ]; then
  say ""
  say "The server on this PC stays stopped. Never start it while the board runs it: both would be the same Tailscale machine."
  say "To go back: stop it on the board first (sudo segap-mgmt stop, then sudo segap-mgmt disable), then on this PC:"
  say "  docker compose -p $PROJECT start tailscale tshelper server"
  say "What changed on the board meanwhile is not on this PC then."
else
  say ""
  say "The server on this PC runs on unchanged. On the board the copy starts without a network, for a look only."
fi
