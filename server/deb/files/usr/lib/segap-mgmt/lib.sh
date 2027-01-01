# Shared by segap-mgmt, ctl, db-setup and the package's scripts: names, and how each thing is run as the right user.
# shellcheck shell=sh disable=SC2034
#
# Who may do what. root never writes, opens or runs anything in a folder that segapmanaguser owns: it asks a process of
# that user to do it (as_user). Nor does root, or PostgreSQL's superuser, run anything that came out of a dump (data.sh).

LIB=/usr/lib/segap-mgmt
APP=$LIB/app
ETC=/etc/segap-mgmt
VAR=/var/lib/segap-mgmt # root's; its folders "tailscale" and "backup" are segapmanaguser's
BACKUPS=/var/backups/segap-mgmt
LOCK=/run/segap-mgmt.lock
RUNTIME=/etc/systemd/system # for the rehearsal's drop-ins
ACCOUNT=segapmanaguser
CLUSTER=segap
PGBIN=/usr/lib/postgresql/17/bin
PGCONF=/etc/postgresql/17/$CLUSTER
PGUNIT=postgresql@17-$CLUSTER.service
TARGET=segap-mgmt.target
TS_SOCKET=/run/segap-mgmt-tailscale/tailscaled.sock
TS_STATE=$VAR/tailscale/tailscaled.state

say() { printf '%s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }
booted() { [ -d /run/systemd/system ]; }

# as <user> <command...>: that user with its own groups and nothing else: no rights, none to be had, an empty environment,
# and no terminal it could type into.
as() (
	who=$1
	shift
	cd /
	exec 9>&- # the lock of only_one
	exec setsid --wait setpriv --reuid "$who" --regid "$who" --init-groups --inh-caps=-all --bounding-set=-all --no-new-privs \
		env -i PATH=$PGBIN:/usr/bin:/bin LC_ALL=C.UTF-8 HOME=/nonexistent "$@"
)
as_user() { as $ACCOUNT "$@"; }
tool() { as_user /usr/bin/node --max-old-space-size=64 $LIB/tool.mjs "$@"; }
mgmtctl() { as_user /usr/bin/node --max-old-space-size=64 $APP/api/dist/tools/mgmtctl.js "$1"; }
ts() { as_user /usr/bin/tailscale --socket=$TS_SOCKET "$@"; }

# setting <name>: from server.env; empty if it isn't there
setting() { sed -n "s/^$1=//p" $ETC/server.env 2>/dev/null | tail -n 1; }

# put_file <file> <mode> <group>: standard input becomes the file, all of it or not at all, also in a power cut.
put_file() {
	rm -f "$1.new"
	(umask 077 && cat >"$1.new") && chgrp "$3" "$1.new" && chmod "$2" "$1.new" && sync "$1.new" && mv "$1.new" "$1" && sync "${1%/*}"
}
# set_setting <name> <value>: in server.env; the rest of the file stays as the user has it.
set_setting() {
	N=$1 V=$2 awk 'BEGIN { n = ENVIRON["N"]; v = ENVIRON["V"] }
		index($0, n "=") == 1 { if (!done) print n "=" v; done = 1; next } { print }
		END { if (!done) print n "=" v }' $ETC/server.env | put_file $ETC/server.env 640 $ACCOUNT
}

db_port() {
	port=$(sed -n "s/^port *= *\([0-9]*\).*/\1/p" $PGCONF/postgresql.conf 2>/dev/null | tail -n 1)
	echo "${port:-5433}"
}
# pg <user> <program> [arguments]: one of PostgreSQL's programs at the server's own cluster.
# As segapmanaguser it is the role segap, which owns the data; as postgres the superuser. That one doesn't look into the
# schema public: with an operator or a function there a dump could slip its own code into the superuser's statements.
pg() (
	who=$1 program=$2
	shift 2
	role=postgres path=pg_catalog
	[ "$who" = postgres ] || role=segap path=pg_catalog,public
	as "$who" env PGHOST=/run/postgresql PGPORT="$(db_port)" PGUSER=$role PGOPTIONS="-c search_path=$path -c client_min_messages=warning" PGAPPNAME=segap-mgmt $PGBIN/"$program" "$@"
)
# sql <user> <database> <statement...>: each in a transaction of its own; values without decoration
sql() (
	who=$1 db=$2
	shift 2
	for s in "$@"; do pg "$who" psql -XqAt -v ON_ERROR_STOP=1 -d "$db" -c "$s" </dev/null || exit 1; done
)
has_database() { [ "$(sql postgres postgres "select 1 from pg_database where datname = '$1'")" = 1 ]; }

cluster_on() {
	if booted; then
		systemctl start $PGUNIT 9>&-
	else
		pg_ctlcluster --skip-systemctl-redirect 17 $CLUSTER status >/dev/null 2>&1 || pg_ctlcluster --skip-systemctl-redirect 17 $CLUSTER start 9>&-
	fi || return 1
	# Debian's unit ends well also when PostgreSQL doesn't start.
	n=0
	until $PGBIN/pg_isready -q -h /run/postgresql -p "$(db_port)"; do
		n=$((n + 1))
		[ $n -lt 60 ] || return 1
		sleep 1
	done
}

healthy() { curl -fs -m 5 -o /dev/null "http://$(at)/healthz"; }
port() {
	p=$(setting MGMT_PORT)
	echo "${p:-8080}"
}
# at: where the server listens. Not on 127.0.0.1: see segap-mgmt-tailscaled.service.
at() {
	h=$(setting MGMT_HOST)
	echo "${h:-127.0.0.1}:$(port)"
}
# wait_healthy <seconds>: a start takes 9 to 13 seconds on a small board, longer with changes to the database.
wait_healthy() {
	end=$(($(cut -d. -f1 /proc/uptime) + $1))
	until healthy; do
		[ "$(cut -d. -f1 /proc/uptime)" -lt $end ] || return 1
		sleep 1
	done
}

# only_one [<seconds to wait>]: one change at a time. The lock is held until the program ends.
only_one() {
	mask=$(umask)
	umask 077 # whoever may read the file could hold the lock for good
	exec 9>$LOCK
	umask "$mask"
	flock -w "${1:-0}" 9
}
# prerm makes this note at an upgrade, and it goes when there is a backup from before. As long as it is there the server's unit
# doesn't start: the new version may change the database, and the old one can't read that any more.
UPGRADING=$VAR/upgrading
UPGRADE_TEXT="an upgrade isn't complete: there is no backup from before it, and the new version may change the database. So the server stays off. If the card is full, make some space. Then: sudo dpkg --configure -a; sudo segap-mgmt backup; sudo segap-mgmt start. (To start it without a backup: sudo rm $UPGRADING; sudo segap-mgmt start)"
# The rehearsal's drop-ins (data.sh) are also what says that this is one.
rehearsal() { [ -e $RUNTIME/segap-mgmt.service.d/rehearsal.conf ]; }

# swap <from> <to> [<from> <to>]: new names for databases, all at once or not at all, also in a power cut. TimescaleDB's own
# processes are in each of them and come back at once: they are sent away until the change gets in between.
swap() {
	change="alter database $1 rename to $2"
	[ $# -lt 4 ] || change="$change; alter database $3 rename to $4"
	n=0
	until why=$(sql postgres postgres "select pg_terminate_backend(pid) from pg_stat_activity where datname in ('$1', '${3:-$1}')" "$change" 2>&1 >/dev/null); do
		n=$((n + 1))
		[ $n -lt 30 ] || { say "$why" >&2; return 1; }
		sleep 1
	done
}
