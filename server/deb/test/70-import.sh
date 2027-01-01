# The move. The file is made here as export.sh makes it; with /fixture.tar.d (made from Docker's database image) also from
# another PostgreSQL package, PostGIS and toolkit version.
section "a made-up old server"
OLDKEY=$(head -c 32 /dev/urandom | base64 -w0) OLDER=$(head -c 32 /dev/urandom | base64 -w0)
# pack <folder>: as export.sh does
pack() {
	(cd "$1" && { grep -v '^sha256' manifest; for f in server.env secret.env counts.tsv segap.dump tailscaled.state; do [ ! -e $f ] || echo "sha256.$f=$(sha256sum <$f | cut -d' ' -f1)"; done; } >m && mv m manifest
		tar --format=ustar --owner=0 --group=0 --numeric-owner --mode=0600 -cf - manifest server.env secret.env counts.tsv segap.dump $([ ! -e tailscaled.state ] || echo tailscaled.state)) >"$1.tar"
}
M=/root/move; rm -rf $M; mkdir $M
DB=postgres db "create database oldone owner segap" >/dev/null
sleep 1; segap-mgmt backup >/dev/null
DB=oldone db "create extension timescaledb; create extension postgis" >/dev/null
DB=oldone db "select timescaledb_pre_restore()" >/dev/null
L=$(ls /var/backups/segap-mgmt/segap-*.dump | tail -n 1)
/usr/lib/postgresql/17/bin/pg_restore -l "$L" | grep -v EXTENSION >/tmp/l; chmod 644 /tmp/l
(cd /; cat "$L" | runuser -u postgres -- pg_restore -p 5434 -d oldone -L /tmp/l)
DB=oldone db "select timescaledb_post_restore()" >/dev/null
printf 'MGMT_SECRET_KEY=%s\nMGMT_SECRET_KEYS_OLD=%s\n' "$OLDKEY" "$OLDER" >$M/secret.env
printf 'MGMT_SECRET_KEY=%s\nMGMT_SECRET_KEYS_OLD=\n' "$OLDER" >/tmp/older.env
DB=oldone db "delete from sites; insert into sites (name, notes) values ('old 1', '$(secret one $M/secret.env)'), ('old 2', '$(secret two /tmp/older.env)'), ('old 3', ''), ('old 4', ''), ('old 5', '')" >/dev/null
DB=oldone db "insert into devices (name, token_hash) select 'd' || n, decode(md5(n::text), 'hex') from generate_series(1, 20) n" >/dev/null || DB=oldone db "select column_name, is_nullable, column_default from information_schema.columns where table_name = 'devices' and is_nullable = 'NO'"
DB=oldone db "insert into phone_samples (time, device_id) select now() - n * interval '7 minutes', d.id from devices d, generate_series(1, 2000) n" >/dev/null
DB=oldone db "select compress_chunk(c) from show_chunks('phone_samples', older_than => interval '2 days') c" >/dev/null
DB=oldone db "call refresh_continuous_aggregate('phone_5m', null, null)" >/dev/null
echo "     devices, measurements: $(DB=oldone db 'select (select count(*) from devices), (select count(*) from phone_samples)')"
counts() { # <database>
	DB=$1 db "select format('select %L || e''\\t'' || count(*) from public.%I;', relname, relname) from pg_class c where relnamespace = 'public'::regnamespace and relkind = 'r' and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')" >/tmp/q
	(cd /; runuser -u postgres -- psql -XqAt -p 5434 -d "$1" </tmp/q)
}
counts oldone >$M/counts.tsv
(cd /; runuser -u postgres -- pg_dump -p 5434 -Fc oldone 2>/dev/null) >$M/segap.dump
DB=postgres db "drop database oldone with (force)" >/dev/null
printf 'MGMT_PUBLIC_URL=https://old-server.example.ts.net\nMGMT_SERVER_NAME=Old server\nMGMT_LOG_LEVEL=info\n' >$M/server.env
VER=$(db "select extversion from pg_extension where extname = 'timescaledb'")
printf 'format=1\nkind=rehearsal\ncreated=2027-01-01T00:00:00Z\npostgresql=17\ntimescaledb=%s\npostgis=3.5.2\nowner=segap\nmigration=x\n' "$VER" >$M/manifest
pack $M
if [ -e /fixture/segap.dump ]; then
	rm -rf $M; cp -r /fixture $M; OLDKEY=$(sed -n 's/^MGMT_SECRET_KEY=//p' $M/secret.env); pack $M
	echo "     from Docker's image: $(tr '\n' ' ' <$M/manifest | cut -c1-200)"
fi
OLDSITES=$(sed -n 's/^sites\t//p' $M/counts.tsv)
was() { md5sum /etc/segap-mgmt/secret.env /etc/segap-mgmt/server.env | cut -c1-32 | tr '\n' ' '; databases; }
HERE_BEFORE=$(was)

section "files that aren't right"
bad_file() { # <what> <what it says>
	no_ "$1" segap-mgmt import /root/x.tar --yes; says "  it says so" "$2"
}
x() { rm -rf /root/x /root/x.tar; cp -r $M /root/x; }
x; echo "users	99" >>/root/x/counts.tsv; sed -i '0,/^users\t/{/^users\t/d}' /root/x/counts.tsv; pack /root/x; bad_file "another number of rows" "don't have as many rows"; sed 's/^/     /' /tmp/out
x; sed -i 's/^timescaledb=.*/timescaledb=2.11.0/' /root/x/manifest; pack /root/x; bad_file "another TimescaleDB" "the data needs TimescaleDB 2.11.0"; tail -n 1 /tmp/out | sed 's/^/     /'
db "insert into schema_migrations (name) values ('900_later.sql')"
x; (cd /; runuser -u postgres -- pg_dump -p 5434 -Fc segap 2>/dev/null) >/root/x/segap.dump; pack /root/x
db "delete from schema_migrations where name = '900_later.sql'"
bad_file "a newer server's data" "doesn't know these changes to the database: 900_later.sql."; tail -n 1 /tmp/out | sed 's/^/     /'
x; sed -i "s#^MGMT_SECRET_KEY=.*#MGMT_SECRET_KEY=$(head -c 32 /dev/urandom | base64 -w0)#" /root/x/secret.env; pack /root/x; bad_file "another key" "can't be read with the keys in the file"
x; pack /root/x; head -c 200000 /root/x.tar >/root/y; mv /root/y /root/x.tar; bad_file "cut off" "damaged"
x; pack /root/x; (cd /root/x && ln -sf /etc/shadow evil && tar -rf /root/x.tar evil); bad_file "a link in it" "something in it that export.sh doesn't make"
x; pack /root/x; (cd /root/x && cp manifest m2 && tar -rf /root/x.tar --transform 's#m2#../../etc/evil#' -P m2); bad_file "a path in it" "something in it"
x; echo "MGMT_SECRET_KEYS_OLD=NODE_OPTIONS=--version" >>/root/x/secret.env; sed -i 's/^MGMT_SECRET_KEYS_OLD=.*/&" X=1/' /root/x/secret.env; pack /root/x; bad_file "something else than keys" "no usable secret key"
x; echo x >/root/x/tailscaled.state; pack /root/x; bad_file "a rehearsal with a Tailscale state" "must not have a Tailscale state"
is "after all of them the server is as it was" "$(was) $(sites)" "$HERE_BEFORE 3"

section "a rehearsal"
if /usr/bin/systemd-run --quiet --wait --collect --pipe -p User=$U -p IPAddressDeny=any -p IPAddressAllow=localhost /usr/bin/node /usr/lib/segap-mgmt/tool.mjs fence; then ok "systemd can close the network here"; else bad "systemd can't close the network here: the container needs more rights"; fi
echo no >/tmp/answer
no_ "over a server in use it asks" setsid segap-mgmt import $M.tar </dev/null; says "  it says so" "is in use"
cp /etc/resolv.conf /tmp/resolv; echo "nameserver 127.0.0.1" >/etc/resolv.conf
yes_ "the import" segap-mgmt import $M.tar --yes; sed 's/^/     /' /tmp/out
cat /tmp/resolv >/etc/resolv.conf
says "  a DNS server on 127.0.0.1: it warns, as setup does" "WARNING: this board asks a DNS server on 127.0.0.1"; says "    and says what to do" "sudo systemctl edit segap-mgmt-tailscaled.service"
no_ "  the file is deleted" test -e $M.tar
is "  its data" "$(db 'select count(*) from sites')" "$OLDSITES"
has "  status says what it is" "$(segap-mgmt status)" "this is a copy for a look only"
is "  its Tailscale stays off, also after a restart" "$(segap-mgmt restart >/dev/null; on segap-mgmt-tailscaled.service) $(pgrep -c tailscaled)" "inactive 0"
p=$(prop MainPID segap-mgmt.service)
is "  the address is the board's" "$(sed -n 's/^MGMT_PUBLIC_URL=//p' /etc/segap-mgmt/server.env)" "http://127.0.0.1:8080"
is "  the running server is behind the fence" "$(prop IPAddressDeny segap-mgmt.service | xargs -n 1 | sort | xargs) $(prop IPAddressAllow segap-mgmt.service | xargs -n 1 | sort | xargs)" "$(printf '%s\n' 0.0.0.0/0 ::/0 | sort | xargs) $(printf '%s\n' 127.0.0.0/8 ::1/128 | sort | xargs)"
no_ "  setup refuses" segap-mgmt setup; says "  it says why" "rehearsal"
is "  both keys are known" "$(sed -n 's/^MGMT_SECRET_KEY=//p' /etc/segap-mgmt/secret.env) $(grep -c -F "$KEY1" /etc/segap-mgmt/secret.env)" "$OLDKEY 1"
yes_ "  a package upgrade keeps the fence" dpkg -i "$PKG"
yes_ "    " test -e /etc/systemd/system/segap-mgmt.service.d/rehearsal.conf

section "the move"
sed -i 's/^kind=.*/kind=final/' $M/manifest
echo '{"_machinekey":"made-up","_current-profile":"made-up"}' >$M/tailscaled.state
pack $M
touch /tmp/old-runs
no_ "the old one still runs" env SEGAP_MGMT_PAUSE=1 segap-mgmt import $M.tar --yes; tail -n 1 /tmp/out | sed 's/^/     /'; says "  it says so" "The old server still runs"
yes_ "  the rehearsal stays fenced" test -e /etc/systemd/system/segap-mgmt.service.d/rehearsal.conf
rm /tmp/old-runs
R=$(was)
no_ "one that fails at the last step" env SEGAP_MGMT_WAIT=0 segap-mgmt import $M.tar --yes; tail -n 2 /tmp/out | sed 's/^/     /'; says "  it says so" "the board is as it was"; hasnt "  no warning with another DNS server" "$(cat /tmp/out)" "a DNS server on"
is "  it is: keys, settings, databases" "$(was)" "$R"
yes_ "  the rehearsal is back behind its fence" test -e /etc/systemd/system/segap-mgmt.service.d/rehearsal.conf
no_ "  and has no Tailscale" pgrep tailscaled
yes_ "  the file is still there" test -e $M.tar
segap-mgmt import $M.tar --yes >/tmp/cut 2>&1 &
until_ 300 eval 'databases | grep -q segap_old'; pkill -9 -f 'sbin/segap-mgmt import'; sleep 4
has "cut off while the imported server is tried: status says so" "$(segap-mgmt status)" "one isn't finished, or an import"
no_ "  another import waits" segap-mgmt import $M.tar --yes; says "  it says what to do" "sudo segap-mgmt restore --back"
no_ "  keeping it isn't a way: the Tailscale login is missing" segap-mgmt restore --keep --yes
yes_ "  back" segap-mgmt restore --back --yes
is "  keys, settings, databases" "$(was)" "$R"
yes_ "  the rehearsal is behind its fence" test -e /etc/systemd/system/segap-mgmt.service.d/rehearsal.conf
no_ "  and has no Tailscale" pgrep tailscaled
is "  nothing is left over" "$(ls -d /etc/segap-mgmt/*.before /etc/segap-mgmt/*.import /etc/segap-mgmt/importing /etc/segap-mgmt/moved 2>/dev/null)" ""
echo again >/etc/segap-mgmt/importing
no_ "cut off after that: there is no way back" segap-mgmt restore --back --yes; says "  it says what to do" "sudo segap-mgmt import FILE"
echo "nameserver 127.0.0.1" >/etc/resolv.conf
yes_ "from standard input" sh -c "segap-mgmt import - --yes <$M.tar"; sed 's/^/     /' /tmp/out
cat /tmp/resolv >/etc/resolv.conf
says "  a DNS server on 127.0.0.1: it warns" "WARNING: this board asks a DNS server on 127.0.0.1"; says "    and once more at the end" "NOT YET DONE: the DNS server"
is "  address, name, cookies" "$(sed -n 's/^MGMT_PUBLIC_URL=//p; s/^MGMT_SERVER_NAME=//p; s/^MGMT_SECURE_COOKIES=//p' /etc/segap-mgmt/server.env | tr '\n' ' ')" "https://old-server.example.ts.net Old server true "
no_ "  the fence is gone" ls /etc/systemd/system/segap-mgmt.service.d/rehearsal.conf
is "  the Tailscale state is there, for its user only" "$(stat -c '%a %U' /var/lib/segap-mgmt/tailscale/tailscaled.state) $(grep -c made-up /var/lib/segap-mgmt/tailscale/tailscaled.state /var/lib/segap-mgmt/tailscale/tailscaled.state.before-import 2>/dev/null | head -n 1 | cut -d: -f2)" "600 $U 1"
yes_ "  its Tailscale runs" until_ 30 pgrep tailscaled
is "  data" "$(db 'select count(*) from sites') $(databases)" "$OLDSITES postgres segap"
is "  nothing is left over" "$(ls -d /var/lib/segap-mgmt/work /etc/segap-mgmt/*.before /etc/segap-mgmt/*.import /etc/segap-mgmt/importing 2>/dev/null)" ""
yes_ "  a backup of it" segap-mgmt backup
segap-mgmt stop >/dev/null
sleep 1
rm -f /etc/segap-mgmt/moved; segap-mgmt start >/dev/null
