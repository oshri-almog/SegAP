# A backup on another card: another key, another TimescaleDB. It needs the internet, for an older package of TimescaleDB.
section "a backup, and a board with an older TimescaleDB"
OLDER=2.31.2
sudo() { "$@"; }
apt() { command apt -y "$@" </dev/null; }
# say_it: shows it, and keeps it for what_it_says, which runs the command with which a refusal ends
say_it() { cp /tmp/out /tmp/refused; sed 's/^/     /' /tmp/out; }
what_it_says() { eval "$(sed -n 's/.*: \(sudo apt update && .*\)/\1/p' /tmp/refused)"; }
fresh() { { dpkg --purge segap-mgmt; rm -rf /var/backups/segap-mgmt; dpkg -i "$PKG"; } >/dev/null 2>&1; }
in_database() { db "select extversion from pg_extension where extname = 'timescaledb'"; }
key() { sed -n "s/^MGMT_SECRET_KEY${1:-}=//p" /etc/segap-mgmt/secret.env; }
site() { db "insert into sites (name, notes) values ('$1', '$(secret "$@")')"; }
names() { db "select string_agg(name, ',' order by name) from sites"; }
# readable: how many of the stored passwords the server's own code can read, and how many not
readable() { (cd /; as $U node /usr/lib/segap-mgmt/tool.mjs secrets segap); }
state() { echo "$(md5sum </etc/segap-mgmt/secret.env) $(names) $(databases) $(in_database) $(healthy && echo runs)"; }
# dump_as <version> <file>: the present data, but it says that it is from that TimescaleDB ("": it says nothing)
dump_as() {
	local was; was=$(in_database)
	if [ -n "$1" ]; then db "update _timescaledb_catalog.metadata set value = '$1' where key = 'timescaledb_version'"; else db "delete from _timescaledb_catalog.metadata where key = 'timescaledb_version'"; fi
	as $U sh -c 'cd /; PGHOST=/run/postgresql PGPORT=5434 PGUSER=segap /usr/lib/postgresql/17/bin/pg_dump -Fc segap 2>/dev/null' >"$2"
	db "delete from _timescaledb_catalog.metadata where key = 'timescaledb_version'"
	db "insert into _timescaledb_catalog.metadata (key, value, include_in_telemetry) values ('timescaledb_version', '$was', false)"
}
fresh
NEWER=$(in_database)
site newer; segap-mgmt backup >/dev/null; cat /var/backups/segap-mgmt/*.dump >/root/newer.dump; NEWERKEY=$(key)
echo "the data needs it: sudo apt update && sudo apt install --allow-downgrades 'timescaledb-2-postgresql-17=$OLDER~*' 'timescaledb-2-loader-postgresql-17=$OLDER~*'" >/tmp/refused
dpkg --purge segap-mgmt >/dev/null 2>&1
what_it_says >/tmp/apt 2>&1 || tail -n 5 /tmp/apt
fresh
is "the board's TimescaleDB, and the backup's" "$(in_database) $NEWER" "$OLDER $NEWER"
# The old server has an older key, too, as after a move.
OLDKEY2=$(head -c 32 /dev/urandom | base64 -w0)
printf 'MGMT_SECRET_KEY=%s\nMGMT_SECRET_KEYS_OLD=\n' "$OLDKEY2" >/tmp/older.env
sed -i "s#^MGMT_SECRET_KEYS_OLD=.*#MGMT_SECRET_KEYS_OLD=$OLDKEY2#" /etc/segap-mgmt/secret.env; segap-mgmt restart >/dev/null
site older; site oldest /tmp/older.env
segap-mgmt backup >/dev/null; cat /var/backups/segap-mgmt/*.dump >/root/older.dump; OLDKEY1=$(key); segap-mgmt show-key --yes >/root/safe
S=$(state)
no_ "it refuses" sh -c 'echo no | segap-mgmt restore /root/newer.dump --yes --key-stdin'; say_it
says "  it says which one it needs" "the data needs TimescaleDB $NEWER, and this board has an older one, $OLDER. Nothing was changed."
is "  nothing was changed" "$(state)" "$S"
yes_ "  the command it names" what_it_says
yes_ "  then it works, with the other server's key" sh -c "echo '$NEWERKEY' | segap-mgmt restore /root/newer.dump --yes --key-stdin"; say_it
is "  data, TimescaleDB, passwords" "$(names) $(in_database) $(readable)" "newer $NEWER 1 0"
is "  the keys: its own stays the first" "$(key) $(key S_OLD)" "$OLDKEY1 $OLDKEY2,$NEWERKEY"

section "a package that doesn't contain the backup's TimescaleDB any more"
dump_as 2.11.0 /root/ancient.dump
S=$(state)
no_ "it refuses" segap-mgmt restore /root/ancient.dump --yes; say_it
says "  it says which one it needs" "the data needs TimescaleDB 2.11.0, and this board's package, $NEWER, doesn't contain that old one any more"
is "  nothing was changed" "$(state)" "$S"
sed -i "s/2\.11\.0/$OLDER/g" /tmp/refused # one that the package source still has
yes_ "  such a command works" what_it_says
yes_ "  then a backup of that version, too, over data the package can't read" segap-mgmt restore /root/older.dump --yes; say_it
is "  data, TimescaleDB, passwords" "$(names) $(in_database) $(readable)" "older,oldest $OLDER 2 0"

section "a new card"
apt install timescaledb-2-postgresql-17 >/tmp/apt 2>&1 || tail -n 5 /tmp/apt
fresh
NEWKEY=$(key)
is "a new key, the newest TimescaleDB" "$([ "$NEWKEY" != "$OLDKEY1" ] && echo new) $(in_database)" "new $NEWER"
S=$(state)
no_ "without the old key" setsid segap-mgmt restore /root/older.dump --yes; say_it; says "  it says what is missing" "2 of the backup's stored passwords were made with another key"; says "  and how to give it" "--key-stdin"
no_ "with a wrong one" sh -c "echo '$NEWERKEY' | segap-mgmt restore /root/older.dump --yes --key-stdin"; says "  it says so" "can't read 2 of them"
no_ "with one of the two" sh -c "echo '$OLDKEY1' | segap-mgmt restore /root/older.dump --yes --key-stdin"; says "  it says so" "can't read 1 of them"
for k in "x" "*" "$(head -c 31 /dev/urandom | base64)" ""; do no_ "  not a key: '$k'" sh -c "printf '%s' '$k' | segap-mgmt restore /root/older.dump --yes --key-stdin"; done
no_ "the key as an argument" segap-mgmt restore /root/older.dump "$OLDKEY1" --yes; hasnt "  it isn't repeated" "$(cat /tmp/out)" "$OLDKEY1"
no_ "  nor like this" segap-mgmt restore /root/older.dump "--key=$OLDKEY1" --yes; hasnt "  it isn't repeated" "$(cat /tmp/out)" "$OLDKEY1"
is "after all of them nothing was changed" "$(state)" "$S"
# typed [<wait for this> <type this>]...: the restore in a terminal; what it shows is in /tmp/tty. A ~ is a short pause.
typed() {
	rm -f /tmp/in /tmp/tty; mkfifo /tmp/in; touch /tmp/tty
	script -qefc "segap-mgmt restore /root/older.dump" /tmp/tty </tmp/in >/dev/null &
	local p=$! part
	exec 7>/tmp/in
	while [ $# -gt 0 ]; do
		until_ 60 grep -qF "$1" /tmp/tty || echo "     not seen: $1"
		while IFS= read -r part; do printf '%b' "$part" >&7; sleep 0.1; done < <(tr '~' '\n' <<<"$2")
		shift 2
	done
	wait $p; local rc=$?
	exec 7>&-
	return $rc
}
# killed_when <command...>: the restore is cut off as soon as that is so
killed_when() {
	echo "$OLDKEY1,$OLDKEY2" | segap-mgmt restore /root/older.dump --yes --key-stdin >/tmp/cut 2>&1 &
	local end=$((SECONDS + 120)); until "$@" || [ $SECONDS -ge $end ]; do :; done
	pkill -9 -f 'sbin/segap-mgmt restore' || echo "     it had ended already"
}
site mine
K=$(md5sum </etc/segap-mgmt/secret.env)
killed_when test -e /etc/segap-mgmt/secret.env.restore
is "killed as soon as the key is in a file: nothing was changed" "$(md5sum </etc/segap-mgmt/secret.env) $(names) $(readable) $(healthy && echo runs)" "$K mine 1 0 runs"
is "  who may read that file" "$(stat -c '%a %U %G' /etc/segap-mgmt/secret.env.restore)" "640 root $U"
killed_when grep -qF "$OLDKEY1" /etc/segap-mgmt/secret.env
is "killed as soon as the server has the key: it has all of them" "$(key) $(key S_OLD) $(stat -c '%a %U %G' /etc/segap-mgmt/secret.env)" "$NEWKEY $OLDKEY1,$OLDKEY2 640 root $U"
segap-mgmt restore --back --yes >/dev/null 2>&1; segap-mgmt start >/dev/null 2>&1 # which of the two it needs is a matter of milliseconds
is "  and the data from before" "$(names) $(readable) $(healthy && echo runs)" "mine 1 0 runs"
sed -i 's/^MGMT_SECRET_KEYS_OLD=.*/MGMT_SECRET_KEYS_OLD=/' /etc/segap-mgmt/secret.env; db "delete from sites" >/dev/null
# A card that is full where the key goes.
cp -a /etc/segap-mgmt /tmp/etc; mount -t tmpfs -o size=64k,mode=755 none /etc/segap-mgmt; cp -a /tmp/etc/. /etc/segap-mgmt; head -c 100000 /dev/zero >/etc/segap-mgmt/full 2>/dev/null
no_ "no space for the key" sh -c "echo '$OLDKEY1,$OLDKEY2' | segap-mgmt restore /root/older.dump --yes --key-stdin"; says "  it says so" "the key could not be stored"
is "  the key is as it was, and nothing is left over" "$(md5sum </etc/segap-mgmt/secret.env) $(ls /etc/segap-mgmt | tr '\n' ' ')" "$(md5sum </tmp/etc/secret.env) full secret.env server.env "
umount /etc/segap-mgmt; rm -rf /tmp/etc
# A new card's database is small and says nothing about the backup's.
mkdir -p /tmp/df; printf '#!/bin/sh\necho; echo "x x x 600 x x"\n' >/tmp/df/df; chmod 755 /tmp/df/df; truncate -s 50M /tmp/big.dump
no_ "a big backup, and 600 MB free" env PATH="/tmp/df:$PATH" segap-mgmt restore /tmp/big.dump --yes; says "  it says so" "there are 600 MB free, and this needs about 1150 MB"
rm -rf /tmp/df /tmp/big.dump
S=$(state)
no_ "asked for it in a terminal: Enter stops" typed "it isn't shown" '\n'
is "  nothing was changed" "$(state)" "$S"
(while [ ! -e /tmp/seen.end ]; do cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\0' ' '; echo; sleep 0.05; done) >/tmp/seen &
yes_ "a wrong one, then both lines of show-key at once, in two pieces as over a slow connection" typed "it isn't shown" "$NEWERKEY\n" "weren't made with that one" "$(sed 's/$/\\n/; s/OLD=....../&~/' /root/safe | tr -d '\n')" "Type yes" 'yes\n'
touch /tmp/seen.end; sleep 1
tr -d '\r' </tmp/tty | grep -v '^Script' | sed 's/^/     /'
is "  data, TimescaleDB, passwords" "$(names) $(in_database) $(readable)" "older,oldest $OLDER 2 0"
is "  the keys: its own stays the first, the wrong one isn't there" "$(key) $(key S_OLD)" "$NEWKEY $OLDKEY1,$OLDKEY2"
is "  the file is root's, and nothing is left over" "$(stat -c '%a %U %G' /etc/segap-mgmt/secret.env) $(ls /etc/segap-mgmt | tr '\n' ' ')$(ls -d /var/lib/segap-mgmt/work 2>/dev/null)" "640 root $U secret.env server.env "
journalctl --no-pager -o cat >/tmp/journal
has "  the processes were looked at" "$(grep -aoF 'segap-mgmt restore' /tmp/seen | head -n 1)" "segap-mgmt restore"
for k in "$NEWERKEY" "$OLDKEY1" "$OLDKEY2" "$NEWKEY"; do is "  a key on the screen, in a process's arguments, in the journal" "$(grep -caF "$k" /tmp/tty) $(grep -caF "$k" /tmp/seen) $(grep -caF "$k" /tmp/journal)" "0 0 0"; done
yes_ "the server makes a backup of it" segap-mgmt backup
yes_ "  which needs no key here" segap-mgmt restore "$(ls /var/backups/segap-mgmt | tail -n 1)" --yes; hasnt "  and asks for none" "$(cat /tmp/out)" "another key"
dump_as "" /root/silent.dump
yes_ "a backup that doesn't say its TimescaleDB" segap-mgmt restore /root/silent.dump --yes
is "  data, TimescaleDB, passwords" "$(names) $(in_database) $(readable)" "older,oldest $OLDER 2 0"
rm -f /root/*.dump /root/safe /tmp/older.env
unset -f sudo apt
