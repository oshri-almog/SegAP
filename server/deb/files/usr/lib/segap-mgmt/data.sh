# Restoring a backup and importing a move: into a database beside the present one, which stays until the new one has
# answered. Sourced by segap-mgmt, after lib.sh.
# shellcheck shell=sh disable=SC2154
#
# A dump is a program for the database. One that comes from a hostile hand must not run as PostgreSQL's superuser, who could
# also read other clusters. So the superuser only makes the empty database with its extensions; everything from the dump
# runs as the role segap, which for that time may also fill TimescaleDB's own tables.

WORK=/var/lib/segap-mgmt/work # root only; deleted at the end, and at every boot (tmpfiles.d)

# Space that PostgreSQL gets back when the card is full: without any it doesn't start again. In its own folder, so it writes it.
SPARE=/var/lib/postgresql/17/segap/segap-mgmt.spare
spare_off() { as postgres rm -f $SPARE; }

work_begin() {
	umask 077
	work_end
	spare_off
	mkdir $WORK
	# PostgreSQL may be down, on a full card: it comes back with the space. (changeover ends this.)
	loading=1
	trap 'spare_off; [ -z "${loading:-}" ] || db_back; work_end' EXIT
	trap 'exit 130' INT TERM HUP
	trap : PIPE # the connection that shows the messages is gone: it goes on without them
}
db_back() {
	cluster_on || cluster_on # the first may have met it while it was still stopping
	[ "${WAS:-}" != active ] || systemctl start --no-block segap-mgmt.service
}
work_end() {
	rm -rf /var/lib/segap-mgmt/work
	rm -f /etc/segap-mgmt/secret.env.restore /etc/segap-mgmt/secret.env.restore.new
	for d in segap_new segap_setup; do
		! has_database $d 2>/dev/null || drop $d
	done
}
drop() { sql postgres postgres "drop database if exists $1 with (force)" >/dev/null 2>&1; }

# room <MB>: on the card
room() {
	free=$(df -Pm /var/lib/postgresql | awk 'NR == 2 { print $4 }')
	[ "$free" -ge "$1" ] || die "there are $free MB free, and this needs about $1 MB. Free some space first (sudo apt clean)"
}

# room_for <bytes of a dump>: for its database, which is several times as big, and a copy of it
room_for() { room $((${1:-0} / 1048576 * 15 + 530)); }

# later_changes: the dump's changes to the database (api/migrations) that this version doesn't have. The dump says them as
# text: nothing of it is loaded.
later_changes() {
	pg $ACCOUNT pg_restore -a -n public -t schema_migrations -f - <$WORK/segap.dump >$WORK/changes 2>/dev/null || return 1
	ls $APP/api/migrations >$WORK/known
	awk -F '\t' '$0 == "\\." { rows = 0 }
		rows { print $name }
		/^COPY public\.schema_migrations \(/ {
			rows = 1; name = 1; columns = $0; sub(/^[^(]*\(/, "", columns); sub(/\).*/, "", columns)
			n = split(columns, c, ", "); for (i = 1; i <= n; i++) if (c[i] == "name") name = i
		}' $WORK/changes | LC_ALL=C tr -cd 'A-Za-z0-9_.\n-' | grep -vxFf $WORK/known | sort
}

# dump_version: the TimescaleDB that the dump was made with. It writes its version into a table of its own, which is in every
# dump; older backups have it, too.
dump_version() {
	pg $ACCOUNT pg_restore -a -n _timescaledb_catalog -t metadata -f - <$WORK/segap.dump 2>/dev/null |
		awk -F '\t' '$1 == "timescaledb_version" { print $2; exit }' | grep -xE '[0-9]+(\.[0-9]+){1,2}'
}

# check_dump <timescaledb version>: whether $WORK/segap.dump can be loaded here. Before anything is changed or asked.
check_dump() {
	pg $ACCOUNT pg_restore -l <$WORK/segap.dump >$WORK/all 2>/dev/null && grep -q ' TABLE public schema_migrations ' $WORK/all ||
		die "the file is damaged, or isn't a backup of this server. Nothing was changed"
	# The server would start with a newer one's data, and work on tables it doesn't know.
	later=$(later_changes) || die "the file is damaged. Nothing was changed"
	[ -z "$later" ] || die "the data is from a newer server: version $(dpkg-query -W -f '${Version}' segap-mgmt) on this board doesn't know these changes to the database: $(echo $later). This board needs the version that the data comes from, or a later one. Get the newest with install.sh (sudo sh install.sh, as when the server was installed), then try again. Nothing was changed"
	# A package has its own version and many older ones.
	[ "$(sql postgres postgres "select 1 from pg_available_extension_versions where name = 'timescaledb' and version = '$1'")" != 1 ] || return 0
	here=$(sql postgres postgres "select default_version from pg_available_extensions where name = 'timescaledb'")
	if dpkg --compare-versions "$1" gt "$here"; then
		die "the data needs TimescaleDB $1, and this board has an older one, $here. Nothing was changed. Get the newer one, then try again: sudo apt update && sudo apt install timescaledb-2-postgresql-17"
	fi
	die "the data needs TimescaleDB $1, and this board's package, $here, doesn't contain that old one any more. Nothing was changed. Get the older package, then try again (in between the server here can't run): sudo apt update && sudo apt install --allow-downgrades 'timescaledb-2-postgresql-17=$1~*' 'timescaledb-2-loader-postgresql-17=$1~*'"
}

free_now() { df -Pm /var/lib/postgresql | awk 'NR == 2 { print $4 }'; }
# not_full: ends the loading when the card is almost full. PostgreSQL would stop, and not start again without space.
not_full() {
	while sleep 0.5 && kill -0 $$ 2>/dev/null; do
		[ "$(free_now)" -ge 150 ] && continue
		: >$WORK/full
		sql postgres postgres "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'segap_new'" >/dev/null
	done
}

# load <timescaledb version>: $WORK/segap.dump into the new database segap_new, after check_dump
load() {
	# The extensions are made here, in this board's versions. The Docker image has one more, which the server doesn't use.
	grep -vE '^[0-9]+; [0-9]+ [0-9]+ (EXTENSION -|COMMENT - EXTENSION) |toolkit' $WORK/all >$WORK/list
	chmod 644 $WORK/list
	drop segap_new
	drop segap_setup
	sql postgres postgres "create database segap_setup" || return 1
	# Until it is renamed only the superuser gets in (pg_hba.conf).
	sql postgres segap_setup "create extension timescaledb schema public version '$1'" "create extension postgis schema public" \
		"alter database segap_setup owner to segap" || return 1
	own() { # <kind> [<condition>]: TimescaleDB's own tables (r) or sequences (S)
		sql postgres segap_setup "select string_agg(format('%I.%I', n.nspname, c.relname), ', ' order by 1) from pg_class c join pg_namespace n on n.oid = c.relnamespace
			where n.nspname in ('_timescaledb_catalog', '_timescaledb_config', '_timescaledb_internal') and c.relkind = '$1' ${2:-}"
	}
	tables=$(own r) sequences=$(own S) jobs=$(own r "and c.relname = 'bgw_job'")
	[ -n "$tables" ] && [ -n "$sequences" ] && [ -n "$jobs" ] || return 1
	# A job runs as the role that the table of the jobs names.
	role=$(sql postgres postgres "select oid from pg_roles where rolname = 'segap'")
	sql postgres segap_setup "alter table $jobs add constraint segap_only check (id >= 1000 and owner::oid = $role) not valid" \
		"grant usage on schema _timescaledb_catalog, _timescaledb_config, _timescaledb_internal to segap" \
		"grant create on schema _timescaledb_internal to segap" \
		"grant insert, update on $tables, public.spatial_ref_sys to segap" \
		"grant usage, select, update on sequence $sequences to segap" \
		"select public.timescaledb_pre_restore()" >/dev/null || return 1
	swap segap_setup segap_new || return 1
	# shellcheck disable=SC2016
	as postgres sh -c 'fallocate -l 128M "$1" 2>/dev/null || head -c 128M /dev/zero >"$1"' sh $SPARE || return 1
	not_full >/dev/null 2>&1 9>&- & # without the lock of only_one: it may live a moment longer
	watch=$!
	pg $ACCOUNT pg_restore --no-owner --no-privileges --exit-on-error -d segap_new -L /dev/fd/3 <$WORK/segap.dump 3<$WORK/list
	loaded=$?
	kill $watch
	[ $loaded = 0 ] || {
		[ ! -e $WORK/full ] && [ "$(free_now)" -ge 150 ] || echo "The card was almost full: the loading ended there." >&2
		return 1
	}
	sql postgres segap_new "revoke create on schema _timescaledb_internal from segap" \
		"revoke insert, update on $tables, public.spatial_ref_sys from segap" \
		"revoke usage, select, update on sequence $sequences from segap" \
		"alter table $jobs drop constraint segap_only" || return 1
	# Only the superuser may end the restoring. Not with timescaledb_post_restore(): in that database any function, also one of
	# an extension, can be the dump's. TimescaleDB's workers start with PostgreSQL's restart (try_server).
	sql postgres postgres "alter database segap_new reset timescaledb.restoring" || return 1
	sql $ACCOUNT segap_new "analyze" >/dev/null 2>$WORK/err || { cat $WORK/err >&2; return 1; }
}

# check_secrets <file>: the new database's secrets can be read with the keys in that file (in /etc/segap-mgmt)
check_secrets() {
	unreadable=some
	answer=$(as_user env SEGAP_SECRET_FILE="$1" /usr/bin/node --max-old-space-size=64 $LIB/tool.mjs secrets segap_new) || return 1
	secrets=${answer% *} unreadable=${answer#* }
	[ "$unreadable" = 0 ]
}

# ------------------------------------------------------------------ a backup from another installation
#
# Each stored password says which key it was made with: by a part of the key's checksum, so a key can be tried on the dump
# before anything is loaded. A key is never an argument of a program, and is in no file before all that are needed are there.

# need_keys: $WORK/need gets "<how many> <key's name>" for the dump's passwords that this server's keys can't read. Looked
# through are the same tables as in tool.mjs, secrets.
need_keys() {
	grep ' TABLE DATA public ' $WORK/all | grep -vE ' public (spatial_ref_sys|firmware_images|[^ ]*_samples) ' >$WORK/tables
	chmod 644 $WORK/tables
	pg $ACCOUNT pg_restore -a -L /dev/fd/3 -f - <$WORK/segap.dump 3<$WORK/tables 2>/dev/null |
		LC_ALL=C grep -aoE 'v1:[0-9a-f]{8}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:' | cut -d: -f2 | sort | uniq -c >$WORK/need
	for k in $(sed -n 's/^MGMT_SECRET_KEY=//p; s/^MGMT_SECRET_KEYS_OLD=//p' $ETC/secret.env | tr ',' ' '); do
		fits "${k#*:}" || :
	done
}
# fits <key>: takes what that key reads out of $WORK/need; ends with 1 if that is nothing
fits() {
	name=$(printf '%s' "$1" | base64 -d 2>/dev/null | sha256sum | cut -c1-8)
	grep -q " $name\$" $WORK/need || return 1
	grep -v " $name\$" $WORK/need >$WORK/need2
	mv $WORK/need2 $WORK/need
}
needed() { awk '{ n += $1 } END { print n + 0 }' $WORK/need; }

# take_keys <line>: a key, or a line of show-key, which may have several. Those that fit go to $found.
take_keys() {
	line=$(printf '%s' "$1" | tr -d ' \t\r')
	line=${line#MGMT_SECRET_KEY=}
	line=${line#MGMT_SECRET_KEYS_OLD=}
	case "$line" in '' | *[!A-Za-z0-9+/=:,]*) return ;; esac
	for k in $(printf '%s' "$line" | tr ',' ' '); do
		k=${k#*:}
		[ "$(printf '%s' "$k" | base64 -d 2>/dev/null | wc -c)" = 32 ] && fits "$k" || continue
		found=${found:+$found,}$k
	done
}

# old_keys <from standard input: 1>: $found gets the keys that the backup needs and this server doesn't have
old_keys() {
	found=''
	need_keys
	n=$(needed)
	[ "$n" != 0 ] || return 0
	whose="$n of the backup's stored passwords were made with another key than this server's: the key of the server that made the backup, or of this one before it was installed anew"
	if [ -n "$1" ]; then
		while IFS= read -r line || [ -n "$line" ]; do take_keys "$line"; done
		[ "$(needed)" = 0 ] || die "$whose. What came on standard input can't read $(needed) of them. Nothing was changed"
		return 0
	fi
	terminal || die "$whose. Take it from your safe, and give it on standard input: sudo segap-mgmt restore NAME --key-stdin. Nothing was changed"
	say "$whose."
	while [ "$n" != 0 ]; do
		read_hidden "That key, from your safe (it isn't shown; Enter alone stops): " all || die "the terminal can't hide the key"
		trap 'exit 130' INT TERM HUP
		[ -n "$answer" ] || die "nothing was changed"
		take_keys "$answer"
		# show-key may print two lines, and both were pasted.
		while IFS= read -r line; do take_keys "$line"; done <<END
$rest
END
		answer='' rest='' line='' before=$n
		n=$(needed)
		if [ "$n" = "$before" ]; then
			say "The backup's passwords weren't made with that one."
		elif [ "$n" != 0 ]; then
			say "It fits, and $n passwords need one more: that server's MGMT_SECRET_KEYS_OLD."
		fi
	done
}

# ------------------------------------------------------------------ restore

# The server's Tailscale is off whenever the server is: see own-page. as_it_was starts both.
server_off() { systemctl stop segap-mgmt-tailscaled.service segap-mgmt-tshelper.service segap-mgmt.service; }
# changeover: the new database takes the present one's place. The server is off meanwhile.
changeover() {
	trap '' INT TERM HUP # from here on it ends one way or the other
	systemctl stop segap-mgmt-backup.timer segap-mgmt-backup.service
	server_off
	swap segap segap_old segap_new segap && loading=''
}
# try_server: starts it on what is now "segap"; it may have changes of its own to make to older data
try_server() {
	systemctl daemon-reload
	systemctl restart $PGUNIT && systemctl start segap-mgmt.service && wait_healthy "${SEGAP_MGMT_WAIT:-240}"
}
back() {
	server_off
	spare_off
	cluster_on
	swap segap segap_new segap_old segap || die "the earlier database could not be put back by itself. It is complete, under the name segap_old. Try again: sudo segap-mgmt restore --back"
	drop segap_new
}
# as_it_was: what ran before runs again
as_it_was() {
	if [ "$WAS" = active ]; then
		# Each by its name: the target counts as started already.
		systemctl start $TARGET segap-mgmt.service segap-mgmt-tailscaled.service segap-mgmt-tshelper.service segap-mgmt-backup.timer
		wait_healthy 120 || say "The server doesn't answer yet. See: sudo journalctl -u segap-mgmt"
	else
		systemctl stop $TARGET segap-mgmt.service $PGUNIT
	fi
}

# An import that runs has a note, which a power cut leaves: "undo" and what was there before as long as it can be taken back,
# then "again": the data stays, and only the same import once more brings what is still missing (the Tailscale login).
IMPORTING=$ETC/importing
again() { grep -qsx again $IMPORTING; }
unfinished() {
	if again; then
		say "An import was cut off near its end: the data is here, but maybe not the server's Tailscale login."
		say "  Import the same file once more:  sudo segap-mgmt import FILE"
		say "  Or leave it as it is:            sudo segap-mgmt restore --keep"
		return
	elif [ -e $IMPORTING ]; then
		say "An import was cut off. Go back to what was here before, then import the file once more:"
		say "  sudo segap-mgmt restore --back"
		return
	fi
	say "A restore was cut off. The server has the restored data now, and the data from before is still there, too."
	say "  Keep the restored data and delete the other:  sudo segap-mgmt restore --keep"
	say "  Go back to the data from before:              sudo segap-mgmt restore --back"
}

cmd_restore() {
	file='' stdin=''
	while [ $# -gt 0 ]; do
		case "$1" in
		--yes | -y) YES=1 ;;
		--keep | --back) file=$1 ;;
		--key-stdin) stdin=1 ;;
		# Not repeated here: it could be a key.
		-*) die "there is no such option. A key is never an argument: --key-stdin reads it from standard input" ;;
		*)
			[ -z "$file" ] || die "one backup at a time. A key is never an argument: --key-stdin reads it from standard input"
			file=$1
			;;
		esac
		shift
	done
	begin_change
	case "$file" in
	--keep | --back)
		swapped=''
		! has_database segap_old || swapped=1
		if [ -e $IMPORTING ]; then
			[ "$file" = "$(again && echo --keep || echo --back)" ] || { unfinished; exit 1; }
		else
			[ -n "$swapped" ] || die "there is no earlier database: nothing is left to decide"
		fi
		ask "$([ "$file" = --keep ] && echo "This deletes the data from before the restore." || echo "This deletes the restored data.")"
		if [ "$file" = --keep ]; then
			drop segap_old
			rm -f /etc/segap-mgmt/*.before /etc/segap-mgmt/importing
		elif [ -e $IMPORTING ]; then
			import_back
		else
			back
		fi
		as_it_was
		say "Done."
		return
		;;
	esac
	if has_database segap_old || [ -e $IMPORTING ]; then
		unfinished
		exit 1
	fi
	if [ -z "$file" ]; then
		say "Which one? sudo segap-mgmt restore NAME"
		cmd_backups
		exit 1
	fi
	work_begin
	# Before it is copied: a new card's database says nothing about the size of this one.
	room_for "$(as_user stat -c %s "$BACKUPS/${file#"$BACKUPS"/}" 2>/dev/null || stat -Lc %s "$file" 2>/dev/null)"
	# One of the server's own folder is opened by the server's user, and by nobody with more rights.
	case "$file" in
	"$BACKUPS"/*) file=${file#"$BACKUPS"/} ;;
	esac
	case "$file" in
	*/* | .*) [ -f "$file" ] && cat "$file" >$WORK/segap.dump || die "there is no file $file" ;;
	*)
		if as_user test -f "$BACKUPS/$file"; then
			as_user cat "$BACKUPS/$file" >$WORK/segap.dump || die "$file can't be read"
		else
			[ -f "$file" ] && cat "$file" >$WORK/segap.dump || die "there is no backup $file. The list: sudo segap-mgmt backups"
		fi
		;;
	esac
	# One without a version is of before TimescaleDB wrote it down: then this board's is the best guess.
	VERSION=$(dump_version) || VERSION=$(sql $ACCOUNT segap "select extversion from pg_extension where extname = 'timescaledb'")
	check_dump "$VERSION"
	room $(($(sql postgres postgres "select pg_database_size('segap') / 1048576") + 430))
	old_keys "$stdin"
	ask "The server gets the data of $file. What came after it is lost: settings, users, devices and measurements."
	say "Loading the backup beside the present data. The server runs on meanwhile ..."
	load "$VERSION" || die "the backup could not be loaded (TimescaleDB $VERSION). The server's data is unchanged"
	keys=secret.env
	if [ -n "$found" ]; then
		keys=secret.env.restore
		mine=$(sed -n 's/^MGMT_SECRET_KEYS_OLD=//p' $ETC/secret.env)
		secret_file "$(sed -n 's/^MGMT_SECRET_KEY=//p' $ETC/secret.env)" "${mine:+$mine,}$found" | put_file $ETC/$keys 640 $ACCOUNT ||
			die "the key could not be stored. Is the card full? The server's data is unchanged"
	fi
	check_secrets $keys || die "$unreadable of its stored passwords can't be read: the backup is damaged. The server's data is unchanged"
	# Before the data: at no moment is there any without its key. It stays also if the server goes back, and does no harm.
	[ -z "$found" ] || { mv $ETC/$keys $ETC/secret.env && sync $ETC; } || die "the key could not be stored. The server's data is unchanged"
	say "Changing over ..."
	changeover || { as_it_was; die "the databases could not be changed over. The server's data is unchanged"; }
	if try_server; then
		drop segap_old
		as_it_was
		say "Done: the server runs with the data of $file."
		[ -z "$found" ] || say "It has one more key now, for the backup's passwords. Put them all in your safe: sudo segap-mgmt show-key"
	else
		say "The server doesn't answer with that data. Going back ..."
		back
		as_it_was
		die "the server runs with the data from before. Why the other didn't work: sudo journalctl -u segap-mgmt"
	fi
}

# ------------------------------------------------------------------ the move

manifest() { sed -n "s/^$1=//p" $WORK/manifest | head -n 1; }

MEMBERS='manifest server.env secret.env counts.tsv segap.dump tailscaled.state'
unpack() {
	tar -tvf "$1" >$WORK/names 2>/dev/null || die "the file is damaged, or isn't one that export.sh made"
	# Only plain files by these names, and each one's content into a file made here: no path and no link from the archive counts.
	if [ "$(cut -c1 $WORK/names | sort -u)" != - ] || tar -tf "$1" | sort | uniq -d | grep -q . ||
		tar -tf "$1" | grep -qvxE 'manifest|server\.env|secret\.env|counts\.tsv|segap\.dump|tailscaled\.state'; then
		die "the file has something in it that export.sh doesn't make. Nothing was changed"
	fi
	for m in $MEMBERS; do
		if ! tar -tf "$1" | grep -qxF "$m"; then
			[ "$m" = tailscaled.state ] || die "$m is missing in the file: make it again with export.sh"
			continue
		fi
		tar -xOf "$1" "$m" >"$WORK/$m" 2>/dev/null || die "the file is damaged ($m). Copy it again. Nothing was changed"
		[ "$m" = manifest ] || [ "$(sha256sum <"$WORK/$m" | cut -d' ' -f1)" = "$(manifest "sha256.$m")" ] ||
			die "the file is damaged ($m). Copy it again. Nothing was changed"
	done
	[ "$(manifest format)" = 1 ] || die "the file is from another version of export.sh: use the one that belongs to this package's version"
	KIND=$(manifest kind)
	case "$KIND" in
	rehearsal) [ ! -e $WORK/tailscaled.state ] || die "a rehearsal must not have a Tailscale state in it" ;;
	final) [ -e $WORK/tailscaled.state ] || die "the Tailscale state is missing in the file: make it again with export.sh --final" ;;
	*) die "the file doesn't say what it is for: make it again with export.sh" ;;
	esac
	VERSION=$(manifest timescaledb)
	printf '%s\n' "$VERSION" | grep -qxE '[0-9]+(\.[0-9]+){1,2}' || die "the file doesn't say which TimescaleDB it is from"
}

# compare: every table has as many rows as it had there
compare() {
	tab=$(printf '\t')
	! grep -qvE "^[a-z_][a-z0-9_]*${tab}[0-9]+\$" $WORK/counts.tsv || return 1
	LC_ALL=C sort $WORK/counts.tsv >$WORK/there
	sql $ACCOUNT segap_new "select format('select %L || e''\\t'' || count(*) from public.%I;', c.relname, c.relname)
		from pg_class c join pg_namespace n on n.oid = c.relnamespace
		where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
		and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')" >$WORK/count.sql || return 1
	pg $ACCOUNT psql -XqAt -v ON_ERROR_STOP=1 -d segap_new <$WORK/count.sql | LC_ALL=C sort >$WORK/here
	cmp -s $WORK/there $WORK/here && return
	diff $WORK/there $WORK/here | sed -n 's/^</  there:/p; s/^>/  here: /p' | head -n 20
	return 1
}

FENCED='segap-mgmt.service segap-mgmt-backup.service segap-mgmt-tailscaled.service segap-mgmt-tshelper.service'
# fence_on: nothing of the server gets out of this board, and its Tailscale stays off
fence_on() {
	for u in $FENCED; do
		mkdir -p "/etc/systemd/system/$u.d"
		chmod 755 "/etc/systemd/system/$u.d"
		{
			echo "# A rehearsal of the move: this copy must not reach the real devices. \"segap-mgmt import\" takes this away."
			case $u in
			*tailscaled* | *tshelper*) printf '[Unit]\nConditionPathExists=/nonexistent\n' ;;
			*) printf '[Service]\nIPAddressDeny=any\nIPAddressAllow=localhost\n' ;;
			esac
		} | put_file "/etc/systemd/system/$u.d/rehearsal.conf" 644 root
	done
	systemctl daemon-reload
}
fence_off() {
	for u in $FENCED; do
		rm -f "/etc/systemd/system/$u.d/rehearsal.conf"
		rmdir "/etc/systemd/system/$u.d" 2>/dev/null || :
	done
	systemctl daemon-reload
}
fence_works() {
	systemd-run --quiet --wait --collect --pipe -p User=$ACCOUNT -p IPAddressDeny=any -p IPAddressAllow=localhost \
		/usr/bin/node $LIB/tool.mjs fence </dev/null >/dev/null 2>&1
}

# import_back: the board as it was before the import. The keys in between fit both servers' data.
import_back() {
	before=$(cat $IMPORTING)
	server_off
	case "$before" in *fence*) fence_on ;; esac
	[ -z "$swapped" ] || back # without asking the database, which may be what fails
	for f in secret.env server.env; do [ ! -e $ETC/$f.before ] || mv $ETC/$f.before $ETC/$f; done
	case "$before" in *moved*) ;; *) rm -f /etc/segap-mgmt/moved ;; esac
	case "$before" in *fence*) ;; *) fence_off ;; esac
	case "$before" in *again*) echo again | put_file $IMPORTING 644 root ;; *) rm -f /etc/segap-mgmt/importing ;; esac
}

cmd_import() {
	file=''
	while [ $# -gt 0 ]; do
		case "$1" in
		--yes | -y) YES=1 ;;
		-) file=- ;;
		-*) die "unknown option $1" ;;
		*) file=$1 ;;
		esac
		shift
	done
	[ -n "$file" ] || die "which file? sudo segap-mgmt import FILE (export.sh on the old server's computer makes it)"
	begin_change
	if again; then
		drop segap_old
	elif has_database segap_old || [ -e $IMPORTING ]; then
		unfinished
		exit 1
	fi
	work_begin
	if [ "$file" = - ]; then
		cat >$WORK/move.tar
		unpack $WORK/move.tar
		rm -f /var/lib/segap-mgmt/work/move.tar
	else
		[ -f "$file" ] || die "there is no file $file"
		room_for "$(stat -Lc %s "$file")"
		unpack "$file"
	fi
	if [ "$KIND" = rehearsal ]; then
		say "A rehearsal, made $(manifest created): a copy for a look. It will reach nothing but this board."
		fence_works || die "this system can't close the network for a single service, so the copy could reach the real devices. Nothing was changed"
	else
		say "The move, made $(manifest created): this board becomes the server, with the old one's address."
		have tailscaled || die "Tailscale isn't installed here, and the server's address needs it: curl -fsSL https://tailscale.com/install.sh | sh"
		URL=$(sed -n 's/^MGMT_PUBLIC_URL=//p' $WORK/server.env | head -n 1)
		printf '%s\n' "$URL" | grep -qxE 'https://[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?' || die "the file has no usable address of the server"
		host=${URL#https://}
		n=0
		until as_user $LIB/old-server "${host%%:*}" 2>$WORK/err; do
			n=$((n + 1))
			[ $n -lt 4 ] || die "$(cat $WORK/err). If this board is that server already, and this is one more import: sudo segap-mgmt stop, then again"
			sleep "${SEGAP_MGMT_PAUSE:-10}"
		done
	fi
	check_dump "$VERSION"
	room_for "$(wc -c <$WORK/segap.dump)"
	! dns_in_the_way || say "WARNING: $(dns_text "sudo segap-mgmt restart")"
	users=$(sql $ACCOUNT segap "select count(*) from users" 2>/dev/null) || users=0
	if [ "${users:-0}" != 0 ] && ! rehearsal; then
		ask "The server on this board is in use ($users users). Its data is replaced and deleted. To keep a copy first: sudo segap-mgmt backup"
	fi
	say "Loading the data ..."
	load "$VERSION" || die "the data could not be loaded. Nothing was changed"
	compare || die "the tables above don't have as many rows as on the old server. Nothing was changed"
	say "  every table has as many rows as on the old server: $(wc -l <$WORK/there) tables, $(awk '{ n += $2 } END { print n }' $WORK/there) rows"

	# The old server's keys, and behind them this one's: at no moment, also in a power cut, is there data without its key.
	current=$(sed -n 's/^MGMT_SECRET_KEY=//p' $WORK/secret.env | head -n 1)
	keys=$(sed -n 's/^MGMT_SECRET_KEYS_OLD=//p' $WORK/secret.env | head -n 1)
	mine=$(sed -n 's/^MGMT_SECRET_KEY=//p' $ETC/secret.env),$(sed -n 's/^MGMT_SECRET_KEYS_OLD=//p' $ETC/secret.env)
	# They become a part of the server's environment.
	printf '%s' "$current,$keys" | grep -qxE '[A-Za-z0-9+/=:,]*' && printf '%s' "$current" | base64 -d 2>/dev/null | wc -c | grep -qx 32 || die "the file has no usable secret key. Nothing was changed"
	for k in $(printf '%s' "$mine" | tr ',' ' '); do
		case ",$current,$keys," in *",$k,"*) ;; *) keys=${keys:+$keys,}$k ;; esac
	done
	secret_file "$current" "$keys" | put_file $ETC/secret.env.import 640 $ACCOUNT
	check_secrets secret.env.import || {
		rm -f /etc/segap-mgmt/secret.env.import
		die "$unreadable of the stored passwords can't be read with the keys in the file. Nothing was changed"
	}
	say "  every stored password can be read: $secrets"

	say "Changing over ..."
	swapped='' note=undo
	! rehearsal || note="$note fence"
	[ ! -e $ETC/moved ] || note="$note moved"
	! again || note="$note again"
	trap '' INT TERM HUP
	server_off
	cp -p $ETC/secret.env $ETC/secret.env.before && cp -p $ETC/server.env $ETC/server.env.before && echo "$note" | put_file $IMPORTING 644 root || {
		rm -f /etc/segap-mgmt/secret.env.before /etc/segap-mgmt/server.env.before /etc/segap-mgmt/secret.env.import
		as_it_was
		die "the present key could not be put aside. Is the card full? Nothing was changed"
	}
	mv $ETC/secret.env.import $ETC/secret.env
	[ "$KIND" = final ] || fence_on
	if changeover && swapped=1 && { [ "$KIND" = rehearsal ] || take_over_settings; } && try_server; then
		:
	else
		say "The server doesn't answer with that data. Going back ..."
		import_back
		as_it_was
		die "the import failed, and the board is as it was. Why: sudo journalctl -u segap-mgmt"
	fi
	echo again | put_file $IMPORTING 644 root
	drop segap_old
	rm -f /etc/segap-mgmt/secret.env.before /etc/segap-mgmt/server.env.before
	if [ "$KIND" = final ]; then
		# Last: with this the devices come here.
		as_user sh -c 'umask 077; cd /var/lib/segap-mgmt/tailscale || exit
			[ ! -e tailscaled.state ] || mv tailscaled.state tailscaled.state.before-import
			cat >import.tmp && sync import.tmp && mv import.tmp tailscaled.state && sync .' <$WORK/tailscaled.state ||
			die "the data is here, but the Tailscale state could not be written. Run the import again"
	fi
	WAS=active
	systemctl enable --quiet $TARGET
	rm -f /etc/segap-mgmt/importing
	as_it_was
	if [ "$file" != - ]; then
		rm -f "$file" && say "The file with the keys is deleted: $file"
	fi
	if [ "$KIND" = rehearsal ]; then
		say "Done: the copy runs, for a look only. From your computer: ssh -L 8080:$(at) USER@BOARD, then open http://127.0.0.1:8080"
		say "The real move afterwards: export.sh --final there, and the import here in the same way. It replaces this copy."
	else
		say "Done: this board is the server now: $URL"
		say "Look at it: sudo segap-mgmt status. The devices come back within a few minutes."
		say "Keep the secret key in your safe: sudo segap-mgmt show-key"
		! dns_in_the_way || say "NOT YET DONE: the DNS server on 127.0.0.1. See the warning above, or the page gets no certificate."
		say "To go back: sudo segap-mgmt stop && sudo segap-mgmt disable here, then start the old server there."
	fi
}

# take_over_settings: after the data has changed over. The fence falls last: no data of a rehearsal is ever without it.
take_over_settings() {
	set_setting MGMT_PUBLIC_URL "$URL"
	set_setting MGMT_SECURE_COOKIES true
	name=$(sed -n 's/^MGMT_SERVER_NAME=//p' $WORK/server.env | head -n 1)
	# systemd reads quotes and backslashes in its own way
	case "$name" in
	'' | *[\"\'\\\$\`\#]* | *[[:cntrl:]]*) ;;
	*) set_setting MGMT_SERVER_NAME "$name" ;;
	esac
	echo "$URL" | put_file $ETC/moved 644 root
	fence_off
}
