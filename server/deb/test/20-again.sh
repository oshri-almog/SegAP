# Installed again, upgraded, switched off.
section "data to compare"
login $J anna $PW2 >/dev/null
for n in 1 2 3; do api $J POST /sites "{\"name\":\"site $n\"}" >/dev/null; done
# A stored secret, made with the server's own code and key.
secret() { # <text> [<key file>]
	(cd /usr/lib/segap-mgmt/app && node --env-file=/etc/segap-mgmt/server.env --env-file="${2:-/etc/segap-mgmt/secret.env}" --input-type=module -e "
		import { encrypt } from '/usr/lib/segap-mgmt/app/api/dist/crypto.js'; import { loadConfig } from '/usr/lib/segap-mgmt/app/api/dist/config.js';
		const c = loadConfig(); console.log(encrypt({ current: c.secretKey, old: c.oldSecretKeys }, '$1'));")
}
db "update sites set notes = '$(secret made-up)' where name = 'site 1'"
db "insert into devices (name) select 'x' where false" >/dev/null 2>&1
sites() { api $J GET /sites | json sites | grep -o '"name":"[^"]*"' | wc -l; }
is "three sites" "$(sites)" 3
mark() { md5sum /etc/segap-mgmt/secret.env /etc/segap-mgmt/server.env | cut -c1-32 | tr '\n' ' '; }

section "again"
sed -i 's/^MGMT_SERVER_NAME=.*/MGMT_SERVER_NAME=My server/' /etc/segap-mgmt/server.env
M=$(mark)
yes_ "the same version again" dpkg -i "$PKG"
is "  key and settings are as they were" "$(mark)" "$M"
is "  the data, too, and the session" "$(sites)" 3
is "  no backup for that" "$(ls /var/backups/segap-mgmt | wc -l)" 0
yes_ "configured again, as after a break-off" dpkg-reconfigure segap-mgmt
yes_ "  it runs" healthy

section "a trick of a broken-in PostgreSQL"
# root puts the cluster's settings right in a folder of the user postgres.
H=/etc/postgresql/17/segap/pg_hba.conf
as postgres sh -c "ln -s /etc/apt/apt.conf.d $H.segap-new; echo '# changed' >>$H"
yes_ "the package again, with a link where it writes" dpkg -i "$PKG"
no_ "  nothing is written where the link leads" test -e /etc/apt/apt.conf.d/new
is "  the settings are right again" "$(grep -c changed $H) $(stat -c '%F %a %U' $H) $(ls -d $H.segap-new 2>/dev/null)" "0 regular file 640 postgres "
yes_ "  it runs" healthy

section "an upgrade"
later_version "$PKG" /tmp/b.deb
yes_ "the later version" dpkg -i /tmp/b.deb; sed 's/^/     /' /tmp/out
is "  its change to the database is there" "$(db 'select n from later_version')" 1
is "  key, settings and data" "$(mark)$(sites)" "${M}3"
is "  a backup from before" "$(ls /var/backups/segap-mgmt | wc -l) $(as $U /usr/lib/postgresql/17/bin/pg_restore -l "$(ls -d /var/backups/segap-mgmt/*.dump)" | grep -c later_version)" "1 0"
segap-mgmt stop >/dev/null; segap-mgmt disable >/dev/null
yes_ "an upgrade while it is off" dpkg -i --force-downgrade "$PKG"; says "  it says so" "stays off"
is "  and it is off, with its database" "$(on segap-mgmt.service) $(on postgresql@17-segap.service) $(systemctl is-enabled segap-mgmt.target)" "inactive inactive disabled"
segap-mgmt enable >/dev/null; segap-mgmt start >/dev/null
db 'drop table later_version' >/dev/null; db "delete from schema_migrations where name = '900_later.sql'"
is "the lock is root's alone: nobody else can hold it" "$(stat -c '%a %U' /run/segap-mgmt.lock)" "600 root"
exec 8>/run/segap-mgmt.lock; flock 8
no_ "no upgrade during a restore" dpkg -i /tmp/b.deb
exec 8>&-
yes_ "  the server runs on" healthy
is "  in the version it was" "$(dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap-mgmt)" "ii $A"
is "the user's cluster is as it was" "$(users_cluster)" "$CLUSTER_BEFORE"

section "an upgrade without a backup"
tables() { systemctl start postgresql@17-segap; until_ 20 db 'select 1'; db "select count(*) from pg_tables where tablename = 'later_version'"; }
mount -t tmpfs -o size=64k,mode=700,uid="$(id -u $U)",gid="$(id -g $U)" none /var/backups/segap-mgmt
yes_ "the later version, with no space for the backup" dpkg -i /tmp/b.deb; tail -n 3 /tmp/out | sed 's/^/     /'; says "  it says so" "THE BACKUP BEFORE THE UPGRADE FAILED"
is "  the server stays off" "$(on segap-mgmt.service)" inactive
has "  status says why, and what to do" "$(segap-mgmt status)" "sudo segap-mgmt backup; sudo segap-mgmt start"
no_ "  it can't be started" segap-mgmt start; says "    and says why" "there is no backup from before it"
hasnt "  nor over ctl" "$(ctl start </dev/null)" '"ok":true'
no_ "  nor restored" segap-mgmt restore x.dump --yes; says "    and says why" "there is no backup from before it"
systemctl start segap-mgmt.target
is "  nor at a boot" "$(on segap-mgmt.service)" inactive
yes_ "  the same version again doesn't change that" dpkg -i /tmp/b.deb
is "    " "$(on segap-mgmt.service) $(tables)" "inactive 0"
umount /var/backups/segap-mgmt
yes_ "  with space: the backup" segap-mgmt backup
yes_ "  then the server starts" segap-mgmt start
is "  and has changed its database" "$(tables)" 1
back_to_a() { dpkg -i --force-downgrade "$PKG" >/dev/null 2>&1; db 'drop table later_version' >/dev/null; db "delete from schema_migrations where name = '900_later.sql'"; }
back_to_a
rm -f /var/backups/segap-mgmt/*
yes_ "the power fails when the later version is unpacked" dpkg --unpack /tmp/b.deb
rm -f /run/segap-mgmt.was-active; systemctl daemon-reload; systemctl start segap-mgmt.target
is "  the server doesn't start at the next boot" "$(on segap-mgmt.service) $(tables)" "inactive 0"
has "  status says what to do" "$(segap-mgmt status)" "sudo dpkg --configure -a"
yes_ "  that" dpkg --configure -a
is "  there is a backup from before, and the server runs" "$(as $U /usr/lib/postgresql/17/bin/pg_restore -l "$(ls -d /var/backups/segap-mgmt/*.dump)" | grep -c later_version) $(on segap-mgmt.service) $(tables)" "0 active 1"
back_to_a
is "  the data" "$(until_ 60 healthy; sites)" 3

section "the key is gone"
mv /etc/segap-mgmt/secret.env /tmp/secret.env
no_ "no new one is made over existing data" dpkg -i "$PKG"; says "  it says what to do" "Put it back from your safe"
mv /tmp/secret.env /etc/segap-mgmt/secret.env
yes_ "  with the key it goes on" dpkg --configure -a
is "  and runs" "$(sites)" 3
