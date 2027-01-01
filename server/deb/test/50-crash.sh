# Everything of the server is killed at once while it writes, again and again. (A real power cut also loses what the
# kernel hasn't written yet: that is for the board.)
section "kill -9 of everything under load"
login $J anna $PW2 >/dev/null
soon() { for _ in $(seq 1200); do eval "$1" && return; sleep 0.05; done; }
PG=postgresql@17-segap.service
# What the server has confirmed, in order. Each worker writes as fast as it gets answers.
writer() {
	i=0
	while [ ! -e /tmp/stop ]; do
		i=$((i + 1))
		# Not api(): four of them would write the same file of cookies.
		r=$(curl -s -m 20 -b $J -H 'x-requested-with: segap-ui' -H 'content-type: application/json' -d "{\"name\":\"load $1-$i\"}" http://127.0.0.77:8080/api/v1/sites)
		case "$r" in *'"site"'*) echo "load $1-$i" >>/tmp/confirmed.$1 ;; *) sleep 0.2 ;; esac
	done
}
rm -f /tmp/stop /tmp/confirmed.*
for w in 1 2 3 4; do writer $w & done
for round in 1 2 3; do
	sleep 6
	before=$(cat /tmp/confirmed.* | wc -l)
	pkill -9 -u $U; pkill -9 -f '17/segap'
	t=$(now)
	sleep 2
	until_ 200 healthy && ok "round $round: $before confirmed writes, killed, back after $(($(now) - t)) s by itself" || bad "round $round: not back after 200 s: $(journal segap-mgmt | tail -n 5)"
done
# Killed in the moment it starts: systemd then waits for a PostgreSQL that isn't there, by the unit for ten minutes.
mkdir -p /run/systemd/system/$PG.d; printf '[Service]\nTimeoutStartSec=15\n' >/run/systemd/system/$PG.d/test.conf; systemctl daemon-reload
pkill -9 -f '17/segap'; rm -f /run/postgresql/.s.PGSQL.5434
soon '[ -S /run/postgresql/.s.PGSQL.5434 ]'; pkill -9 -f '17/segap'; t=$(now)
sleep 2
until_ 120 healthy && ok "killed while the database starts: back after $(($(now) - t)) s by itself" || bad "killed while the database starts: not back"
rm -r /run/systemd/system/$PG.d; systemctl daemon-reload
sleep 3; touch /tmp/stop; wait $(jobs -p) 2>/dev/null
cat /tmp/confirmed.* | sort >/tmp/confirmed
db "select name from sites where name like 'load %'" | sort >/tmp/there
is "every one of $(wc -l </tmp/confirmed) confirmed writes is there" "$(comm -23 /tmp/confirmed /tmp/there | wc -l)" 0
is "the database's checksums are right" "$(db "select coalesce(sum(checksum_failures), 0) from pg_stat_database")" 0
yes_ "  and every row can be read" segap-mgmt backup
is "the user's cluster wasn't among them" "$(users_cluster)" "$CLUSTER_BEFORE"

section "killed in the middle of a backup"
segap-mgmt backup >/dev/null 2>&1 &
sleep 0.7; pkill -9 -f backup.mjs; pkill -9 pg_dump; wait $! 2>/dev/null
hasnt "no half a file counts" "$(cd /var/backups/segap-mgmt; for f in *.dump; do as $U /usr/lib/postgresql/17/bin/pg_restore -l "$f" >/dev/null 2>&1 || echo "half: $f"; done)" half
yes_ "  the next one works" segap-mgmt backup

section "the installation is cut off"
C=/var/lib/segap-mgmt/cluster
# While it unpacks, at the key, while the cluster is made, when it is there but empty, when the database is there, at the start.
for cut in '[ -e /usr/lib/segap-mgmt/app/package.json ]' '[ -e /etc/segap-mgmt/secret.env ]' "[ -e $C ]" '[ -S /run/postgresql/.s.PGSQL.5434 ]' "grep -qs ready $C" '[ -d /run/segap-mgmt ]'; do
	dpkg --purge segap-mgmt >/dev/null 2>&1; rm -rf /var/backups/segap-mgmt
	dpkg -i "$PKG" >/tmp/cutinst 2>&1 &
	soon "$cut"
	pkill -9 dpkg; pkill -9 -f segap-mgmt.postinst; pkill -9 -f db-setup; pkill -9 -f '17/segap'; pkill -9 initdb; wait 2>/dev/null
	# After a power cut systemd is new, too.
	systemctl list-jobs --no-legend | awk '/segap-mgmt|postgresql/ { print $1 }' | xargs -r systemctl cancel
	systemctl stop segap-mgmt.target segap-mgmt.service $PG; systemctl reset-failed
	state="$(cat /var/lib/segap-mgmt/cluster 2>/dev/null)"
	yes_ "cut when $cut (cluster: ${state:-none}): the next try" sh -c "dpkg --configure -a >/dev/null 2>&1; dpkg -i $PKG"
	yes_ "  it runs" until_ 60 healthy
	is "  databases" "$(databases)" "postgres segap"
done
echo "{\"username\":\"anna\",\"password\":\"$PW2\"}" | ctl first-admin >/dev/null
login $J anna $PW2 >/dev/null
for n in 1 2 3; do api $J POST /sites "{\"name\":\"site $n\"}" >/dev/null; done
KEY1=$(sed -n 's/^MGMT_SECRET_KEY=//p' /etc/segap-mgmt/secret.env)
