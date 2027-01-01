#!/bin/bash
# The board's side of move.sh, one step for each call (docker exec). Its lines are counted there.
. "$(dirname "$0")/lib.sh"
PKG=$DEB/dist/segap-mgmt_${A}_amd64.deb
TS="--socket=/run/segap-mgmt-tailscale/tailscaled.sock"
NAME=segap-mgmt.example.ts.net
look() { DO=look AT=127.0.0.77:8080 node "$HERE/move-api.mjs" 2>&1; }
settings() { md5sum /etc/segap-mgmt/secret.env /etc/segap-mgmt/server.env | cut -c1-32 | xargs; }
counts() { # every table of the server now, as export.sh counts them
	db "select format('select %L || e''\\t'' || count(*) from public.%I;', c.relname, c.relname) from pg_class c where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
		and not relispartition and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e') order by 1" >/tmp/q
	(cd /; runuser -u postgres -- psql -XqAt -p 5433 -d segap </tmp/q)
}
# in_cgroup <unit> <command...>: as a process of that service, behind the same fence
in_cgroup() { (echo $BASHPID >"/sys/fs/cgroup$(prop ControlGroup "$1")/cgroup.procs" && shift && "$@"); }
# connected: the server's Tailscale is there again after a start, and the board's own one has found it
connected() { until_ 60 sh -c "/usr/lib/segap-mgmt/ctl status </dev/null | grep -q '\"state\":\"Running\"'" && until_ 60 tailscale ping -c 1 --timeout 3s --until-direct=false $NAME; }
# tailnet <port>: what answers on the server's Tailscale address there, for another machine of the Tailscale network. The first
# connection after a start of Tailscale often ends at once, so it asks three times.
tailnet() {
	for _ in 1 2 3; do
		a=$( (printf 'GET /healthz HTTP/1.0\r\nHost: %s\r\n\r\n' $NAME; sleep 3) | timeout 12 tailscale nc $NAME "$1" 2>/dev/null | tr -d '\r' | tail -n 1)
		[ -z "$a" ] || break
	done
	echo "$a"
}
closed() { # who can't get at what, with the service running
	for who in segapduser nobody; do
		no_ "$who can't read the key" as $who cat /etc/segap-mgmt/secret.env
		no_ "  nor the Tailscale state" as $who cat /var/lib/segap-mgmt/tailscale/tailscaled.state
		no_ "  nor the backups" as $who ls /var/backups/segap-mgmt
		no_ "  nor tailscaled's socket" as $who tailscale $TS status
		no_ "  nor the helper's" as $who curl -fs --unix-socket /run/segap-mgmt-tshelper/helper.sock http://x/v1/status
		no_ "  nor the console's code" as $who cat /run/segap-mgmt/console-code
		for role in segap postgres; do no_ "  nor the database as $role" as $who psql -h /run/postgresql -p 5433 -U $role -d segap -c 'select 1'; done
	done
}

case $1 in
install)
	section "the board: an empty server"
	yes_ "systemd is up" until_ 60 sh -c 'systemctl is-system-running | grep -qE "running|degraded"'
	yes_ "the package" dpkg -i "$PKG"
	sh /src/openwrt/package/linux/root/files/usr/lib/segap/account.sh segapduser
	install -m 755 /opt/tailscale/tailscaled /usr/sbin/tailscaled; install -m 755 /opt/tailscale/tailscale /usr/bin/tailscale
	# The board's own Tailscale, in the same network as the old server.
	systemd-run --quiet --unit=board-tailscale /usr/sbin/tailscaled --tun=userspace-networking --port=0 --no-logs-no-support --statedir=/var/lib/tailscale --socket=/var/run/tailscale/tailscaled.sock
	until_ 20 tailscale status --json
	yes_ "the board's own Tailscale" timeout 60 tailscale up --login-server=http://mgmtdeb-control:8888 --auth-key="$KEY" --hostname=board --accept-dns=false
	yes_ "  it sees the old server" until_ 60 tailscale ping -c 1 --timeout 3s --until-direct=false $NAME
	yes_ "the server answers" healthy
	;;
rehearsal)
	section "the rehearsal on the board"
	yes_ "import" segap-mgmt import /root/move.tar --yes; sed 's/^/     /' /tmp/out
	says "  rows compared" "every table has as many rows"; says "  stored passwords tried" "every stored password can be read: "
	no_ "  the file is deleted" test -e /root/move.tar
	is "  the tables in use now have the rows of the file, but for sessions and the audit log" "$(counts | grep -vE '^(sessions|audit_log)	' | sort | diff - <(grep -vE '^(sessions|audit_log)	' /root/counts.tsv | sort) | head -n 5)" ""
	l=$(look); echo "     $l"
	is "  the admin of the old server can log in and sees its data" "$(echo "$l" | json devices) $(echo "$l" | json online) $(echo "$l" | json sites)" '3 0 ["before the move"]'
	yes_ "the control server answers the board" curl -fs -m 5 -o /dev/null http://mgmtdeb-control:8888/health
	no_ "  and not a process of the server" in_cgroup segap-mgmt.service curl -fs -m 5 -o /dev/null http://mgmtdeb-control:8888/health
	yes_ "  which still reaches the board itself" in_cgroup segap-mgmt.service curl -fs -m 5 -o /dev/null http://127.0.0.77:8080/healthz
	is "its Tailscale is off" "$(on segap-mgmt-tailscaled.service)" inactive
	;;
refused)
	section "the old server's Tailscale runs again by mistake"
	before=$(settings)
	yes_ "the board sees it" until_ 60 tailscale ping -c 1 --timeout 3s --until-direct=false $NAME
	no_ "the import refuses" env SEGAP_MGMT_PAUSE=2 segap-mgmt import /root/move.tar --yes; says "  it says so" "The old server still runs as $NAME"; tail -n 1 /tmp/out | sed 's/^/     /'
	is "  nothing was changed" "$(settings) $(test -e /root/move.tar && echo there)" "$before there"
	;;
final)
	section "the move on the board"
	yes_ "import" segap-mgmt import /root/move.tar --yes; sed 's/^/     /' /tmp/out
	yes_ "its Tailscale runs" until_ 40 sh -c "systemctl is-active segap-mgmt-tailscaled.service"
	is "  the state is its user's only" "$(stat -c '%a %U %G' /var/lib/segap-mgmt/tailscale/tailscaled.state) $(stat -c '%a %U' /var/lib/segap-mgmt/tailscale)" "600 $U $U 700 $U"
	yes_ "  it is logged in, without anybody doing anything" until_ 60 sh -c "setpriv --reuid $U --regid $U --init-groups tailscale $TS status --json | grep -q '\"BackendState\": \"Running\"'"
	is "  the same address as before" "$(as $U tailscale $TS ip -4)" "$IP"
	is "the page's address, the cookies" "$(sed -n 's/^MGMT_PUBLIC_URL=//p; s/^MGMT_SECURE_COOKIES=//p' /etc/segap-mgmt/server.env | xargs)" "https://$NAME true"
	is "no fence" "$(prop IPAddressDeny segap-mgmt.service)" ""
	is "the tables have the rows of the old server at its end, but for sessions and the audit log" "$(counts | grep -vE '^(sessions|audit_log)	' | sort | diff - <(grep -vE '^(sessions|audit_log)	' /root/counts.tsv | sort) | head -n 5)" ""
	;;
devices)
	section "the devices come back to the board"
	for n in 1 2 3; do systemd-run --quiet --unit=sim-$n -p Restart=always -p RestartSec=3 node /sim/sim.mjs --server http://127.0.0.77:8080 --state /root/sim-$n.json --interval 5; done
	yes_ "all three, with what they had" sh -c "for i in 1 2 3 4 5 6; do sleep 5; DO=look AT=127.0.0.77:8080 node $HERE/move-api.mjs | grep -q '\"online\":3' && exit 0; done; exit 1"
	a=$(db "select count(*) from phone_samples"); sleep 12
	is "  and their measurements are stored" "$([ "$(db "select count(*) from phone_samples")" -gt "$a" ] && echo yes)" yes
	;;
tailnet)
	section "what the Tailscale network reaches"
	as $U tailscale $TS serve --bg --http=80 http://127.0.0.77:8080 >/dev/null 2>&1
	systemd-run --quiet --unit=other node -e 'require("http").createServer((q, r) => r.end("another program\n")).listen(9000, "127.0.0.1")'
	until_ 10 curl -fs http://127.0.0.1:9000/
	yes_ "another machine reaches it" connected
	has "the published page" "$(tailnet 80)" '"ok":true'
	for p in 8080 8081 8082 9000; do is "  port $p of the board's loopback: nothing" "$(tailnet $p)" ""; done
	# The same without the filter, so that the line above means something.
	mkdir -p /run/systemd/system/segap-mgmt-tailscaled.service.d
	printf '[Service]\nIPAddressDeny=\n' >/run/systemd/system/segap-mgmt-tailscaled.service.d/open.conf
	systemctl daemon-reload; systemctl restart segap-mgmt-tailscaled.service
	connected
	is "  without the unit's filter it would be another program's port" "$(tailnet 9000)" "another program"
	is "    and still none of the server's" "$(tailnet 8080)$(tailnet 8081)$(tailnet 8082)" ""
	rm /run/systemd/system/segap-mgmt-tailscaled.service.d/open.conf
	systemctl daemon-reload; systemctl restart segap-mgmt-tailscaled.service
	connected
	systemctl stop other
	as $U tailscale $TS serve reset >/dev/null 2>&1
	;;
everyday)
	section "ctl"
	a() { ctl "$@" | tee /tmp/a | json ok; }
	is "status" "$(a status </dev/null) $(json server </tmp/a) $(json details.server.state </tmp/a) $(json details.server.phones </tmp/a) $(json details.tailscale.state </tmp/a)" "true active ok 3 Running"
	sed 's/^/     /' /tmp/a
	is "address" "$(a address </dev/null) $(json url </tmp/a)" "true https://$NAME"
	is "disable, enable" "$(a disable </dev/null) $(systemctl is-enabled segap-mgmt.target) $(a enable </dev/null) $(systemctl is-enabled segap-mgmt.target)" "true disabled true enabled"
	is "stop, start, restart" "$(a stop </dev/null) $(on segap-mgmt.service) $(a start </dev/null) $(on segap-mgmt.service) $(a restart </dev/null) $(on segap-mgmt.service)" "true inactive true active true active"
	is "first-admin when there is one" "$(echo '{"username":"berta","password":"made-up-Password-9"}' | a first-admin) $(json error </tmp/a)" "false There is a user already. To give an admin a new password, use reset-password."
	is "reset-password" "$(echo '{"username":"anna","password":"made-up-Password-8"}' | a reset-password)" true
	is "  the new one works, the old one doesn't" "$(PW=made-up-Password-8 DO=login AT=127.0.0.77:8080 node "$HERE/move-api.mjs") $(DO=login AT=127.0.0.77:8080 node "$HERE/move-api.mjs")" '{"status":200} {"status":401}'
	echo "{\"username\":\"anna\",\"password\":\"$PW\"}" | ctl reset-password >/dev/null
	is "backup, backups" "$(a backup </dev/null) $(a backups </dev/null) $([ "$(json backups.0.bytes </tmp/a)" -gt 10000 ] && echo not empty)" "true true not empty"
	for v in shell show-key restore import; do is "  nor $v" "$(a $v </dev/null)" false; done

	section "a restore of the moved server"
	b=$(ls /var/backups/segap-mgmt | tail -n 1)
	DO=site NAME="after the backup" AT=127.0.0.77:8080 node "$HERE/move-api.mjs" >/dev/null
	is "one more site" "$(look | json sites)" '["after the backup","before the move"]'
	yes_ "restore" segap-mgmt restore "$b" --yes; sed 's/^/     /' /tmp/out
	is "  the admin logs in, and the site is gone" "$(look | json sites)" '["before the move"]'
	is "  Tailscale goes on with the same address" "$(until_ 40 as $U tailscale $TS ip -4; as $U tailscale $TS ip -4)" "$IP"
	yes_ "  the devices come back again" sh -c "for i in 1 2 3 4 5 6 7 8; do sleep 5; DO=look AT=127.0.0.77:8080 node $HERE/move-api.mjs | grep -q '\"online\":3' && exit 0; done; exit 1"

	section "rights and size"
	closed
	for u in segap-mgmt segap-mgmt-tailscaled segap-mgmt-tshelper; do
		p=$(prop MainPID $u.service)
		is "$u: user, rights, none to be had" "$(ps -o user:20= -p "$p" | tr -d ' ') $(sed -n 's/^CapEff:\t//p; s/^CapBnd:\t//p; s/^NoNewPrivs:\t//p' "/proc/$p/status" | xargs)" "$U 0000000000000000 0000000000000000 1"
	done
	for u in segap-mgmt segap-mgmt-tailscaled segap-mgmt-tshelper postgresql@17-segap; do
		echo "     memory of $u: $(for p in $(cat "/sys/fs/cgroup$(prop ControlGroup $u.service)/cgroup.procs"); do sed -n 's/^Pss: *\([0-9]*\).*/\1/p' "/proc/$p/smaps_rollup" 2>/dev/null; done | awk '{ n += $1 } END { print int(n / 1024) }') MB (Pss of all its processes)"
	done
	systemd-analyze security --no-pager 2>/dev/null | grep -E 'segap-mgmt|postgresql@17-segap' | sed 's/^/     /'
	;;
off)
	section "the board is switched off"
	systemctl stop sim-1 sim-2 sim-3
	yes_ "stop" segap-mgmt stop; yes_ "disable" segap-mgmt disable
	is "nothing of it runs" "$(pgrep -u $U -c .)" 0
	;;
twice)
	section "the board is started while the old server runs"
	yes_ "the board sees the old one" until_ 60 tailscale ping -c 1 --timeout 3s --until-direct=false $NAME
	segap-mgmt start >/dev/null 2>&1
	sleep 15
	is "its Tailscale stays away" "$(pgrep -u $U -c tailscaled)" 0
	has "  the log says why" "$(journal segap-mgmt-tailscaled | tail -n 15)" "The old server still runs as $NAME"
	segap-mgmt stop >/dev/null
	;;
esac
[ $failed = 0 ]
