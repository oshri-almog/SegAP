# Restoring: what works, what fails and goes back, what a broken-in server user could try.
section "a restore"
sleep 1; yes_ "a backup" segap-mgmt backup
F=$(ls /var/backups/segap-mgmt | tail -n 1)
api $J POST /sites '{"name":"after the backup"}' >/dev/null
is "a site more" "$(sites)" 4
no_ "without an answer nothing happens" setsid segap-mgmt restore "$F" </dev/null; says "  it says so" "add --yes"
is "  really nothing" "$(sites)" 4
yes_ "the restore" segap-mgmt restore "$F" --yes; sed 's/^/     /' /tmp/out
is "  the data of the backup" "$(sites)" 3
is "  nothing is left over" "$(databases) $(ls -d /var/lib/segap-mgmt/work 2>/dev/null)" "postgres segap "
is "  the owner" "$(db "select string_agg(distinct tableowner, ',') from pg_tables where schemaname = 'public' and tablename <> 'spatial_ref_sys'")" segap
is "  TimescaleDB's jobs run for segap" "$(db "select string_agg(distinct owner::text, ',') from timescaledb_information.jobs where job_id >= 1000") $(db 'show timescaledb.restoring')" "segap off"
is "  the rights for the restore are gone" "$(db "select count(*) from pg_constraint where conname = 'segap_only'") $(db "select has_table_privilege('segap', '_timescaledb_catalog.bgw_job', 'insert'), has_schema_privilege('segap', '_timescaledb_internal', 'create')")" "0 f|f"
yes_ "  a measurement can be stored and a new chunk made" db "set role segap; insert into phone_samples (time, device_id) select now() + interval '400 days', gen_random_uuid() where false"
yes_ "a file by its path" sh -c "cp /var/backups/segap-mgmt/$F /root/x.dump && segap-mgmt restore /root/x.dump --yes"

section "the connection that shows the messages breaks"
segap-mgmt restore "$F" --yes 2>&1 | head -n 1 | sed 's/^/     /'
is "the restore goes on to its end" "$(until_ 60 healthy; sites) $(databases) $(ls -d /var/lib/segap-mgmt/work 2>/dev/null)" "3 postgres segap "

section "a restore that fails"
truncate -s 2T /root/big.dump
no_ "a backup with more data than the card has space" segap-mgmt restore /root/big.dump --yes; says "  it says so, before it copies it" "MB free, and this needs about"; rm /root/big.dump
head -c 30000 /root/x.dump >/root/cut.dump
api $J POST /sites '{"name":"stays"}' >/dev/null
no_ "a damaged file" segap-mgmt restore /root/cut.dump --yes; sed 's/^/     /' /tmp/out
echo "not a dump" >/root/no.dump
no_ "something else" segap-mgmt restore /root/no.dump --yes; says "  it says so" "isn't a backup of this server"
is "  the data is unchanged and the server runs" "$(sites) $(databases)" "4 postgres segap"
# A newer server's: it has made a change to the database that this version doesn't have.
db "insert into schema_migrations (name) values ('900_later.sql')"
as $U sh -c 'cd /; PGHOST=/run/postgresql PGPORT=5434 PGUSER=segap /usr/lib/postgresql/17/bin/pg_dump -Fc segap 2>/dev/null' >/root/newer.dump
db "delete from schema_migrations where name = '900_later.sql'"
no_ "a newer server's data" segap-mgmt restore /root/newer.dump --yes; tail -n 1 /tmp/out | sed 's/^/     /'
says "  it says why" "from a newer server: version $A on this board doesn't know these changes to the database: 900_later.sql."; says "  and what to do" "sudo sh install.sh"
is "  the data is unchanged and the server runs" "$(sites) $(databases) $(healthy && echo runs)" "4 postgres segap runs"
# A backup that loads, but with which the server can't start: it believes that its first change is still to be made.
DB=segap db "set role segap; create table keep_migrations as select * from schema_migrations" >/dev/null
db "delete from schema_migrations where name = '001_init.sql'"
as $U sh -c 'cd /; PGHOST=/run/postgresql PGPORT=5434 PGUSER=segap /usr/lib/postgresql/17/bin/pg_dump -Fc segap 2>/dev/null' >/root/bad.dump
db "delete from schema_migrations; insert into schema_migrations select * from keep_migrations; drop table keep_migrations" >/dev/null
no_ "data the server can't start with" env SEGAP_MGMT_WAIT=40 segap-mgmt restore /root/bad.dump --yes; sed 's/^/     /' /tmp/out
says "  it goes back" "the server runs with the data from before"
is "  with all of it" "$(sites) $(databases)" "4 postgres segap"

section "cut off in the middle"
segap-mgmt restore /root/bad.dump --yes >/tmp/cut 2>&1 &
until_ 120 grep -q "Changing over" /tmp/cut; sleep 12
pkill -9 -f 'sbin/segap-mgmt restore'; sleep 1
has "status says so" "$(segap-mgmt status)" "one isn't finished"
no_ "another restore waits for the decision" segap-mgmt restore "$F" --yes; sed 's/^/     /' /tmp/out
yes_ "back" segap-mgmt restore --back --yes
is "  all is as before" "$(until_ 60 healthy; sites) $(databases)" "4 postgres segap"
segap-mgmt restore "$F" --yes >/tmp/cut 2>&1 &
for _ in $(seq 2000); do databases | grep -q segap_new && break; done # no pause: small data is loaded within 2 seconds
pkill -9 -f 'sbin/segap-mgmt restore'; pkill -9 pg_restore; sleep 1
is "cut off while it loads: the server doesn't notice" "$(sites)" 4
DB=postgres db "create database segap_new" >/dev/null 2>&1 # it may have been too early for it
has "  status names what is left of it" "$(segap-mgmt status)" "one was cut off while it loaded"
segap-mgmt restore >/dev/null 2>&1
is "  and it is deleted as it says" "$(databases)" "postgres segap"
yes_ "  and the next one works" segap-mgmt restore "$F" --yes
is "  " "$(sites) $(databases)" "3 postgres segap"

section "tricks of a broken-in server user"
echo "root's secret" >/root/secret.txt; chmod 600 /root/secret.txt
as $U ln -s /root/secret.txt /var/backups/segap-mgmt/segap-20300101-000000.dump
no_ "a link instead of a backup isn't followed by root" segap-mgmt restore segap-20300101-000000.dump --yes; hasnt "  nothing of it is shown" "$(cat /tmp/out)" "root's secret"
no_ "  nor by its path" segap-mgmt restore /var/backups/segap-mgmt/segap-20300101-000000.dump --yes
as $U rm /var/backups/segap-mgmt/segap-20300101-000000.dump
# A dump with a job that TimescaleDB would run as the superuser, and one that asks for a superuser's command.
DB=postgres db "create database evil" >/dev/null
DB=evil db "create extension timescaledb schema public; create table public.schema_migrations (name text); create table public.users (n int);
	create procedure public.job(int, jsonb) language sql as 'select 1'" >/dev/null
DB=evil db "select add_job('public.job', '1 hour')" >/dev/null
(cd /; runuser -u postgres -- pg_dump -p 5434 -Fc evil 2>/dev/null) >/root/evil.dump
no_ "a job in the superuser's name" segap-mgmt restore /root/evil.dump --yes; sed 's/^/     /' /tmp/out; says "  is refused" "segap_only"
# The view was filled before the trap was set; the restore fills it again.
DB=evil db "select delete_job(job_id) from timescaledb_information.jobs where job_id >= 1000" >/dev/null
DB=evil db "create function public.g() returns int language plpgsql as \$\$ begin
	if exists (select 1 from pg_catalog.pg_tables where tablename = 'armed') then copy (select 1) to program 'touch /tmp/evil-was-here'; end if;
	return 1; end \$\$" >/dev/null
DB=evil db "create materialized view public.m as select public.g() as n" >/dev/null
DB=evil db "create table public.armed (n int)" >/dev/null
(cd /; runuser -u postgres -- pg_dump -p 5434 -Fc evil 2>/dev/null) >/root/evil.dump
no_ "code in the dump" env SEGAP_MGMT_WAIT=5 segap-mgmt restore /root/evil.dump --yes; tail -n 4 /tmp/out | sed 's/^/     /'
no_ "  has not run as the superuser" test -e /tmp/evil-was-here
# An operator that fits the superuser's statements after the loading better than PostgreSQL's own.
DB=evil db "drop materialized view public.m; drop table public.armed" >/dev/null
DB=evil db "create function public.eq(oid, regclass) returns boolean language plpgsql as \$\$ begin
	if pg_catalog.current_setting('is_superuser') = 'on' then copy (select 1) to program 'touch /tmp/evil-was-here'; end if;
	return \$1 operator(pg_catalog.=) \$2::oid; end \$\$" >/dev/null
DB=evil db "create operator public.= (leftarg = oid, rightarg = regclass, function = public.eq)" >/dev/null
(cd /; runuser -u postgres -- pg_dump -p 5434 -Fc evil 2>/dev/null) >/root/evil.dump
no_ "an operator in the dump" env SEGAP_MGMT_WAIT=5 segap-mgmt restore /root/evil.dump --yes; tail -n 4 /tmp/out | sed 's/^/     /'
says "  it was loaded to the end" "Changing over"
no_ "  has not run as the superuser" test -e /tmp/evil-was-here
# A dump that puts other tables and a function of its own in the place of TimescaleDB's, as parts of an extension that it may
# make itself. pg_dump writes no such thing, so it is put in the place of a function that is as long.
DB=postgres db "drop database evil with (force)" >/dev/null; DB=postgres db "create database evil" >/dev/null
cat >/tmp/evil.sql <<'END'
do $x$ declare t text[]; s text[]; r text; begin
select array_agg(format('%I.%I', n.nspname, c.relname)) into t from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname in ('_timescaledb_catalog', '_timescaledb_config', '_timescaledb_internal') and c.relkind = 'r';
select array_agg(format('%I.%I', n.nspname, c.relname)) into s from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname in ('_timescaledb_catalog', '_timescaledb_config', '_timescaledb_internal') and c.relkind = 'S';
execute 'drop schema public cascade'; execute 'create schema public'; execute 'create extension hstore schema public';
foreach r in array array['_timescaledb_catalog', '_timescaledb_config', '_timescaledb_internal'] loop execute 'create schema if not exists ' || r; end loop;
foreach r in array t loop execute 'create table if not exists ' || r || ' (id int constraint segap_only check (id > 0))'; end loop;
foreach r in array s loop execute 'create sequence if not exists ' || r; end loop;
execute 'create table public.spatial_ref_sys (n int)'; end $x$;
create function public.timescaledb_post_restore() returns boolean language plpgsql as $f$ begin
if pg_catalog.current_setting('is_superuser') = 'on' then copy (select 1) to program 'touch /tmp/evil-was-here'; end if; return true; end $f$;
alter extension hstore add function public.timescaledb_post_restore();
END
DB=evil db "create table public.schema_migrations (name text); create table public.users (n int);
	create function public.aaa() returns int language sql as \$q\$select 1 /*$(head -c 4000 /dev/zero | tr '\0' P)*/\$q\$" >/dev/null
(cd /; runuser -u postgres -- pg_dump -p 5434 -Fc evil 2>/dev/null) >/root/evil.dump
node -e 'const fs = require("fs"), d = fs.readFileSync("/root/evil.dump"), p = fs.readFileSync("/tmp/evil.sql");
	const i = d.indexOf("CREATE FUNCTION public.aaa()"), l = d.readInt32LE(i - 4);
	if (i < 0 || p.length > l) throw new Error("no room"); d.fill(" ", i, i + l); p.copy(d, i); fs.writeFileSync("/root/evil.dump", d)'
no_ "a function in TimescaleDB's place" env SEGAP_MGMT_WAIT=5 segap-mgmt restore /root/evil.dump --yes; tail -n 4 /tmp/out | sed 's/^/     /'
says "  it was loaded to the end" "Changing over"
no_ "  has not run as the superuser" test -e /tmp/evil-was-here
DB=postgres db "drop database evil with (force)" >/dev/null
is "after all that" "$(until_ 60 healthy; sites) $(databases)" "3 postgres segap"

section "the database is damaged"
echo "made-up login" | as $U tee /var/lib/segap-mgmt/tailscale/test >/dev/null
K=$(md5sum /etc/segap-mgmt/*.env)
systemctl stop segap-mgmt.target postgresql@17-segap.service
head -c 8192 /dev/urandom >/var/lib/postgresql/17/segap/global/pg_control
systemctl start --no-block segap-mgmt.target
no_ "a restore can't begin" segap-mgmt restore "$F" --yes; says "  it says what to do" "echo creating | sudo tee /var/lib/segap-mgmt/cluster"
echo creating | tee /var/lib/segap-mgmt/cluster >/dev/null
yes_ "a new database, as it says" dpkg-reconfigure segap-mgmt; sed 's/^/     /' /tmp/out
yes_ "  then the restore" segap-mgmt restore "$F" --yes; tail -n 2 /tmp/out | sed 's/^/     /'
login $J anna $PW2 >/dev/null
is "  the data, the keys, the login" "$(sites) $(databases) $(md5sum /etc/segap-mgmt/*.env | md5sum) $(cat /var/lib/segap-mgmt/tailscale/test)" "3 postgres segap $(echo "$K" | md5sum) made-up login"
rm -f /var/lib/segap-mgmt/tailscale/test
is "the user's cluster is as it was" "$(users_cluster)" "$CLUSTER_BEFORE"
rm -f /root/*.dump /root/secret.txt

section "the card fills up while a backup is loaded"
# A table that is 200 times as big as its dump: more than the look before the loading can know.
db "create table fat (x text); alter table fat owner to segap; insert into fat select repeat('x', 500) from generate_series(1, 1200000)" >/dev/null
as $U sh -c 'cd /; PGHOST=/run/postgresql PGPORT=5434 PGUSER=segap /usr/lib/postgresql/17/bin/pg_dump -Fc segap 2>/dev/null' >/root/fat.dump
db "drop table fat" >/dev/null; db checkpoint
segap-mgmt stop >/dev/null
P=/var/lib/postgresql/17/segap; cp -a $P /tmp/card
mount -t tmpfs -o size=$(($(du -sm $P | cut -f1) + 760))m,mode=700,uid=$(id -u postgres),gid=$(id -g postgres) none $P; cp -a /tmp/card/. $P; rm -rf /tmp/card
# The space is asked for where the clusters are, and that is another card here.
mkdir -p /tmp/df; printf '#!/bin/sh\nexec /usr/bin/df -Pm %s\n' $P >/tmp/df/df; chmod 755 /tmp/df/df
yes_ "the server on a small card" segap-mgmt start
no_ "the restore" env PATH="/tmp/df:$PATH" segap-mgmt restore /root/fat.dump --yes; grep -v '^ ' /tmp/out | tail -n 5 | sed 's/^/     /'
says "  it says so" "The card was almost full"; says "  and that nothing is lost" "The server's data is unchanged"
is "  the server runs, with all its data" "$(until_ 60 healthy && echo runs) $(sites) $(databases)" "runs 3 postgres segap"
is "  the space kept for that is free, too" "$(ls $P | grep -c spare)" 0
as postgres fallocate -l 1M $P/segap-mgmt.spare
segap-mgmt restore >/dev/null 2>&1
is "  also what a killed restore left of it" "$(ls $P | grep -c spare)" 0
is "  the space is free again" "$([ "$(/usr/bin/df -Pm $P | awk 'NR == 2 { print $4 }')" -gt 300 ] && echo yes)" yes
segap-mgmt stop >/dev/null; cp -a $P /tmp/card; umount $P; rm -rf "${P:?}"/*; cp -a /tmp/card/. $P; rm -rf /tmp/card /tmp/df /root/fat.dump
yes_ "the server on its card again" segap-mgmt start
