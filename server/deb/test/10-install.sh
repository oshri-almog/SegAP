# The first installation beside a cluster of the user's, without Tailscale.
section "a cluster of the user's, on the port the server would like"
if [ "$HOW" = installer ]; then
	yes_ "a dry run" sh "$DEB/install.sh" --dry-run --deb "$PKG"
	sed 's/^/     /' /tmp/out
	is "  changes nothing" "$(ls /etc/apt/sources.list.d | grep -c segap-mgmt) $(ls /etc/apt/preferences.d | grep -c segap-mgmt)" "0 0"
	no_ "without a terminal and without --yes" setsid sh "$DEB/install.sh" --deb "$PKG"; says "  it says so" "add --yes"
	yes_ "install.sh with the real package sources" sh "$DEB/install.sh" --yes --deb "$PKG"
	grep -E '^==|^  |runs|Next' /tmp/out | tail -40 | sed 's/^/     /'
	is "no cluster that nobody asked for" "$(pg_lsclusters -h | awk '{ print $1 "/" $2 }' | tr '\n' ' ')" "17/segap "
	no_ "nothing is left of the installer's setting" test -e /etc/postgresql-common/createcluster.d/segap-mgmt-install.conf
	apt-cache policy nodejs timescaledb-2-postgresql-17 postgresql-17 | grep -E '^[a-z]|Candidate|^ *[-0-9]+ http| [0-9-]+ https' | sed 's/^/     /'
	others=$(only_there)
	is "the two sources have other packages, too, for a comparison" "$([ "$(echo "$others" | wc -l)" -gt 20 ] && echo yes)" yes
	is "  and supply none of them" "$(supplied $others)" ""
	yes_ "install.sh again" sh "$DEB/install.sh" --yes --deb "$PKG"
	# For the rest of the tests: begin again as on a board whose user has a cluster.
	apt-get purge -y segap-mgmt >/dev/null 2>&1
fi
pg_createcluster -p 5433 17 main >/dev/null 2>&1
systemctl daemon-reload
systemctl start postgresql@17-main
until_ 30 pg_isready -q -p 5433
mine() { (cd /; runuser -u postgres -- psql -XqAt -p 5433 -c "$1" 2>&1); }
mine "create table mine (n int)" >/dev/null; mine "insert into mine select generate_series(1, 1000)" >/dev/null
users_cluster() { echo "$(mine 'select count(*) from mine') $(find /etc/postgresql/17/main -type f -exec cat {} + | md5sum | cut -c1-32) $(stat -c %Y /var/lib/postgresql/17/main/postmaster.pid)"; }
CLUSTER_BEFORE=$(users_cluster)
has "  it runs" "$CLUSTER_BEFORE" "1000 "

section "a test installation made by hand is in the way"
echo "[Unit]" >/etc/systemd/system/segap-mgmt.service
no_ "the package refuses" dpkg -i "$PKG"; says "  it says what to do" "sudo pg_dropcluster --stop 17 segap"
rm /etc/systemd/system/segap-mgmt.service
no_ "nothing was made" test -e /etc/segap-mgmt
dpkg --purge segap-mgmt >/dev/null 2>&1

section "the first installation"
groupadd -f somegroup
yes_ "it installs" dpkg -i "$PKG"
sed 's/^/     /' /tmp/out
says "it runs" "The SegAP management server runs."
yes_ "it answers" healthy
for u in segap-mgmt.target segap-mgmt.service segap-mgmt-tshelper.service segap-mgmt-backup.service segap-mgmt-backup.timer; do
	yes_ "verify $u" systemd-analyze verify $u
	sed 's/^/     it says: /' /tmp/out
done
is "units" "$(on segap-mgmt.target) $(on segap-mgmt.service) $(on postgresql@17-segap.service) $(on segap-mgmt-backup.timer)" "active active active active"
is "without Tailscale on the board its two units are left out" "$(on segap-mgmt-tailscaled.service) $(on segap-mgmt-tshelper.service)" "inactive inactive"
is "only the target is enabled" "$(systemctl list-unit-files 'segap-mgmt*' --state=enabled --no-legend | awk '{ print $1 }' | tr '\n' ' ')" "segap-mgmt.target "
is "the user's cluster is as it was" "$(users_cluster)" "$CLUSTER_BEFORE"
is "its port was taken, so the server has the next" "$(pg_lsclusters -h | awk '$2 == "segap" { print $3 }')" 5434

section "the account"
is "no shell, no home" "$(getent passwd $U | cut -d: -f6,7)" "/nonexistent:/usr/sbin/nologin"
is "expired" "$(getent shadow $U | cut -d: -f8)" 1
has "no password" "x$(getent shadow $U | cut -d: -f2)" "x!"
is "only its own group" "$(id -nG $U)" "$U"
no_ "su" su -s /bin/sh $U -c true
# SegAP's own package, as another session makes it; here only its script.
if [ -f "$DEB/../../openwrt/package/linux/root/files/usr/lib/segap/account.sh" ]; then
	sh "$DEB/../../openwrt/package/linux/root/files/usr/lib/segap/account.sh" segapduser
	is "it shares no group with segapduser" "$(for g in $(id -nG segapduser); do id -nG $U | tr ' ' '\n' | grep -x "$g"; done)" ""
else
	bad "SegAP's account.sh isn't there"
fi
for unit in segap-mgmt.service; do
	p=$(prop MainPID $unit)
	is "$unit: user, rights, none to be had" "$(ps -o user:20= -p "$p" | tr -d ' ') $(sed -n 's/^CapEff:\t//p; s/^CapBnd:\t//p; s/^NoNewPrivs:\t//p' "/proc/$p/status" | tr '\n' ' ')" "$U 0000000000000000 0000000000000000 1 "
done

section "who can read what"
is "the key" "$(stat -c '%a %U %G' /etc/segap-mgmt/secret.env)" "640 root $U"
is "the settings" "$(stat -c '%a %U %G' /etc/segap-mgmt/server.env)" "640 root $U"
is "the folders" "$(stat -c '%a %U' /etc/segap-mgmt /var/lib/segap-mgmt /var/lib/segap-mgmt/tailscale /var/lib/segap-mgmt/backup /var/backups/segap-mgmt | tr '\n' ' ')" "755 root 755 root 700 $U 700 $U 700 $U "
is "nothing of the program belongs to anyone but root, or can be changed by others" "$(find /usr/lib/segap-mgmt /usr/sbin/segap-mgmt /usr/lib/systemd/system/segap-mgmt* \( ! -user root -o -perm /022 \) ! -type l)" ""
for who in segapduser nobody; do
	no_ "$who can't read the key" as $who cat /etc/segap-mgmt/secret.env
	no_ "$who can't read the console's code" as $who ls /run/segap-mgmt/
	for role in segap postgres; do no_ "$who can't get into the database as $role" as $who psql -h /run/postgresql -p 5434 -U $role -d segap -c 'select 1'; done
done
no_ "the server's user is no superuser of the database" as $U psql -h /run/postgresql -p 5434 -U postgres -d segap -c 'select 1'
yes_ "  but gets in as segap" as $U psql -h /run/postgresql -p 5434 -U segap -d segap -c 'select count(*) from devices'
no_ "it can't get into the user's cluster" as $U psql -h /run/postgresql -p 5433 -d postgres -c 'select 1'
is "the database listens on no address" "$(ss -Hltnp | grep -c ':5434')" 0
is "the server listens on this board only" "$(ss -Hltn | awk '{ print $4 }' | grep -E ':808[0-9]$' | sort | tr '\n' ' ')" "127.0.0.77:8080 127.0.0.77:8081 127.0.0.77:8082 "
is "settings of the database" "$(db 'show synchronous_commit') $(db 'show data_checksums') $(db 'show shared_buffers') $(db 'show fsync') $(db 'show jit')" "on on 64MB on off"
is "its owner" "$(db "select pg_get_userbyid(datdba) from pg_database where datname = 'segap'") $(db "select string_agg(distinct tableowner, ',') from pg_tables where schemaname = 'public' and tablename <> 'spatial_ref_sys'")" "segap segap"
systemd-analyze security --no-pager 2>/dev/null | grep -E 'segap-mgmt|postgresql@17-segap' | sed 's/^/     /'

section "the command and ctl"
yes_ "status" segap-mgmt status; sed 's/^/     /' /tmp/out
says "  it names the next step" "sudo segap-mgmt first-admin"; says "  Tailscale" "isn't installed"
no_ "setup without Tailscale" segap-mgmt setup; says "  it says how to install it" "curl -fsSL https://tailscale.com/install.sh | sh"
no_ "not as an ordinary user" as nobody segap-mgmt status; says "  it says so" "run it with sudo"
is "ctl status" "$(ctl status </dev/null | json ok) $(ctl status </dev/null | json details.needsFirstAdmin)" "true true"
ctl status </dev/null | sed 's/^/     /'
no_ "ctl has no other verbs" ctl restore </dev/null; says "  it answers" '{"ok":false,'
for v in shell show-key import purge 'status;id' ../ctl; do is "  nor $v" "$(ctl "$v" </dev/null | json ok)" false; done
is "a second argument, which could be a password" "$(ctl first-admin secret </dev/null | json ok)" false
is "ctl isn't for others" "$(as $U /usr/lib/segap-mgmt/ctl stop </dev/null | json ok)" false
is "first-admin with a password that is too short" "$(echo '{"username":"anna","password":"short"}' | ctl first-admin | json error)" "The password needs 10 to 200 characters."
is "first-admin over ctl" "$(echo "{\"username\":\"anna\",\"password\":\"$PW1\"}" | ctl first-admin)" '{"ok":true,"username":"anna"}'
is "  once only" "$(echo "{\"username\":\"berta\",\"password\":\"$PW1\"}" | ctl first-admin | json ok)" false
is "  she can log in" "$(login $J.1 anna $PW1) $(me $J.1)" "200 anna"
echo "$PW2" >/tmp/pw
yes_ "reset-password with the command" sh -c 'segap-mgmt reset-password anna </tmp/pw'; cat /tmp/out | sed 's/^/     /'
is "  the old session has ended" "$(me $J.1)" ""
is "  the old password is out, the new one in" "$(login $J.1 anna $PW1) $(login $J.1 anna $PW2) $(me $J.1)" "401 200 anna"
no_ "  for somebody who isn't there" sh -c 'segap-mgmt reset-password carla </tmp/pw'; says "  it says so" "There is no user carla."
rm /tmp/pw
has "address" "$(ctl address </dev/null)" '"url":"http://127.0.0.1:8080"'
yes_ "console" segap-mgmt console; says "  it says how to get there" "ssh -L 8081:127.0.0.77:8081 USER@BOARD"
code=$(sed -n 's/.*#code=//p' /tmp/out)
console() { # <code>: the HTTP code of a login at the local console, as through the ssh tunnel
	curl -s -o /dev/null -w '%{http_code}' -H 'host: 127.0.0.1:8081' -H 'x-requested-with: segap-ui' -H "x-segap-console-code: $1" \
		-H 'content-type: application/json' -d "{\"username\":\"anna\",\"password\":\"$PW2\"}" http://127.0.0.77:8081/api/v1/auth/login
}
is "  its link works, and another code doesn't" "$(console "$code") $(console made-up)" "200 403"
is "stop, start" "$(ctl stop </dev/null) $(on segap-mgmt.service) $(on postgresql@17-segap.service) $(ctl start </dev/null) $(on segap-mgmt.service)" '{"ok":true} inactive inactive {"ok":true} active'
is "restart, disable, enable" "$(ctl restart </dev/null) $(ctl disable </dev/null) $(systemctl is-enabled segap-mgmt.target) $(ctl enable </dev/null) $(systemctl is-enabled segap-mgmt.target)" '{"ok":true} {"ok":true} disabled {"ok":true} enabled'
yes_ "the command's stop" segap-mgmt stop; no_ "  status ends with 1" segap-mgmt status; says "  and says so" "is off. To start it: sudo segap-mgmt start"
is "  ctl status works while all is off" "$(ctl status </dev/null | json server)" inactive
yes_ "  start" segap-mgmt start
is "the key comes only after a question" "$(setsid segap-mgmt show-key 2>&1 </dev/null | grep -c MGMT_SECRET_KEY)" 0
KEY1=$(sed -n 's/^MGMT_SECRET_KEY=//p' /etc/segap-mgmt/secret.env)
is "  and with --yes" "$(segap-mgmt show-key --yes)" "MGMT_SECRET_KEY=$KEY1"
is "the key has 32 bytes" "$(echo "$KEY1" | base64 -d | wc -c)" 32
