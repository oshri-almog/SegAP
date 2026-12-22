#!/bin/sh
# tailscale.sh: runs inside a privileged OpenWrt 22.03 x86_64 container (check-tailscale.sh starts it), with
#   /p3          the official Tailscale packages (tailscale_1.106.6_amd64.tgz, optionally tailscale_1.32.3_amd64.tgz),
#                their SHA-256 already checked
#   /segapd-dist segapd's x86_64 build
#   /mnt/segap   an ext4 volume: the "SD card"
# The real segapd runs SegAP with a network that shares its subnet (so it has its own Tailscale node), the real
# tailscaled in its namespace with its private /etc, logged out: it must reach the control server and show a login
# link (NeedsLogin). The router's /etc/resolv.conf and a planted /etc/resolv.pre-tailscale-backup.conf (what GL's
# Tailscale keeps, and what a tailscaled sharing /etc deleted on the GL-MT1300 in P0) must stay byte-identical
# after the start, a SIGKILL, a SIGTERM (tailscaled's own clean-up runs) and SegAP's stop. Stop must leave no
# namespace, link, rule, table or process. With 1.32.3 too: GL's version, from the "router's own" path, its state
# on flash (bound past the private /etc).
set -u

failed=0
checks=0
say() { printf '%s\n' "$*"; }
pass() { checks=$((checks + 1)); say "  PASS  $1"; }
fail() { checks=$((checks + 1)); failed=$((failed + 1)); say "  FAIL  $1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/        | /'; }
ctl() { /usr/sbin/segapd ctl "$@" 2>/dev/null; }
st() { ctl status | jsonfilter -e "$1" 2>/dev/null; }

# waitfor <seconds> <description> <command...>: until the command succeeds.
waitfor() {
	secs=$1 desc=$2
	shift 2
	i=0
	while [ $i -lt "$secs" ]; do
		if "$@" >/dev/null 2>&1; then
			pass "$desc (${i} s)"
			return 0
		fi
		sleep 1
		i=$((i + 1))
	done
	fail "$desc (not within $secs s)" "$(ctl status | jsonfilter -e '@.groups[0].ts' 2>/dev/null); $(tail -n 15 /tmp/segapd.log)"
	return 1
}

say "== container"
mkdir -p /var/lock /var/run/ubus /etc/segap
if opkg update >/tmp/opkg.log 2>&1 && opkg install ip-full rpcd-mod-ucode >>/tmp/opkg.log 2>&1; then
	pass "ip-full and rpcd-mod-ucode from the 22.03 feed"
else
	fail "opkg install ip-full rpcd-mod-ucode" "$(tail -n 5 /tmp/opkg.log)"
	exit 1
fi
# netifd doesn't run here: a stand-in for its "network.interface dump", with wan = the container's eth0 (fw4 and
# segapd both read it).
addr=$(ip -o -4 addr show dev eth0 | awk '{print $4}' | head -n 1)
gw=$(ip -4 route show default | awk '{print $3; exit}')
mkdir -p /usr/share/rpcd/ucode
cat > /usr/share/rpcd/ucode/test-network.uc <<EOF
'use strict';
return { 'network.interface': { dump: { call: function() { return { interface: [ {
	interface: 'wan', up: true, l3_device: 'eth0', device: 'eth0',
	'ipv4-address': [ { address: '${addr%/*}', mask: ${addr#*/} } ],
	route: [ { target: '0.0.0.0', mask: 0, nexthop: '$gw' } ] } ] }; } } } };
EOF
/sbin/ubusd -s /var/run/ubus/ubus.sock >/dev/null 2>&1 &
sleep 1
/sbin/rpcd -s /var/run/ubus/ubus.sock -t 30 >/dev/null 2>&1 &
sleep 2
if ubus call network.interface dump | grep -q '"eth0"'; then pass "network.interface dump: wan on eth0 ($addr via $gw)"; else fail "no network.interface"; exit 1; fi
# No procd here: dnsmasq's init script can't restart it (SegAP's DHCP isn't what this checks).
printf '#!/bin/sh\nexit 0\n' > /etc/init.d/dnsmasq
# A router boots with fw4 loaded (SegAP only reloads it).
if fw4 -q start >/tmp/fw4.log 2>&1 && nft list table inet fw4 >/dev/null 2>&1; then pass "fw4 loaded (wan zone on eth0)"; else fail "fw4 start" "$(cat /tmp/fw4.log)"; exit 1; fi

# install <version> <dir>: the official package's two binaries into dir.
install_ts() {
	rm -rf /tmp/tsx && mkdir -p /tmp/tsx "$2"
	tar -xzf "/p3/tailscale_$1_amd64.tgz" -C /tmp/tsx && cp "/tmp/tsx/tailscale_$1_amd64/tailscale" "/tmp/tsx/tailscale_$1_amd64/tailscaled" "$2/"
}

# The router's DNS as GL's Tailscale leaves it: its backup file next to resolv.conf.
echo "nameserver 192.168.8.1 # GL Tailscale's backup (planted by the test)" > /etc/resolv.pre-tailscale-backup.conf
snap() { find /etc -type f ! -path '/etc/segap/*' ! -path '/etc/config/*' -exec md5sum {} + 2>/dev/null | sort; }
snap > /tmp/etc.0
etc0=$(md5sum < /tmp/etc.0)
dns0=$(md5sum /etc/resolv.conf /etc/resolv.pre-tailscale-backup.conf)
fw0=$(uci -q show firewall | md5sum)
etc_same() { # etc_same <when>
	if [ "$(md5sum /etc/resolv.conf /etc/resolv.pre-tailscale-backup.conf 2>&1)" = "$dns0" ] && [ "$(snap | md5sum)" = "$etc0" ]; then
		pass "$1: the router's /etc/resolv.conf, resolv.pre-tailscale-backup.conf and the rest of /etc are byte-identical"
	else
		fail "$1: the router's /etc changed" "$(snap > /tmp/etc.1; grep -vxFf /tmp/etc.0 /tmp/etc.1 | head -20; ls -l /etc/resolv*)"
	fi
}

# node_checks <label>: the node runs in its namespace, with its private /etc, and is logged out with a login link.
node_checks() {
	label=$1
	waitfor 150 "$label: the node shows a login link (NeedsLogin)" sh -c \
		"[ \"\$(segapd ctl status | jsonfilter -e '@.groups[0].ts.state')\" = NeedsLogin ] && segapd ctl status | jsonfilter -e '@.groups[0].ts.authUrl' | grep -q '^https://login.tailscale.com/'"
	url=$(st '@.groups[0].ts.authUrl')
	say "        login link: ${url%????????}…"
	pid=$(cat /var/run/segap/ts/g1/pid 2>/dev/null)
	if [ -n "$pid" ] && [ "$(ip netns identify "$pid")" = sgts-g1 ]; then pass "$label: tailscaled (pid $pid) runs in namespace sgts-g1"; else fail "$label: tailscaled not in sgts-g1 (pid '$pid')"; fi
	if grep -q 'SegAP: the Tailscale node of Home' "/proc/$pid/root/etc/resolv.conf" 2>/dev/null && ! grep -q 'SegAP' /etc/resolv.conf; then
		pass "$label: tailscaled sees its private /etc (its own resolv.conf); the router's is untouched"
	else
		fail "$label: tailscaled's /etc is not private" "$(cat "/proc/$pid/root/etc/resolv.conf" 2>&1)"
	fi
	rss=$(awk '/^VmRSS/ {print int($2/1024)}' "/proc/$pid/status" 2>/dev/null)
	say "        tailscaled RSS: ${rss:-?} MB; status memMB: $(st '@.groups[0].ts.memMB')"
	etc_same "$label: running"
}

run_segapd() {
	/usr/sbin/segapd run >>/tmp/segapd.log 2>&1 &
	SEGAPD=$!
	waitfor 20 "segapd runs" sh -c '[ "$(segapd ctl status | jsonfilter -e @.state)" = running ]' || { tail -n 20 /tmp/segapd.log; exit 1; }
}

# A network that shares its subnet (its own node) and reaches the tailnet through the router's Tailscale (down
# here: a warning); the storage is named (the volume is an ext4 disk like the GL-MT1300's card).
cat > /etc/segap/config.json <<'EOF'
{"ssid":"SegAP-Test","channel":6,"bssid":"02:00:00:00:00:01","bands":["2g"],"tailscaleStorage":"/mnt/segap",
 "groups":[{"id":"g1","name":"Home","password":"password-g1","gateway":"192.168.10.1","prefix":24,
  "dhcpStart":"192.168.10.100","dhcpEnd":"192.168.10.200","dns1":"1.1.1.1","dns2":"8.8.8.8","shareSubnet":true,"tailscale":true},
  {"id":"g2","name":"Guest","password":"password-g2","gateway":"192.168.20.1","prefix":24,
  "dhcpStart":"192.168.20.100","dhcpEnd":"192.168.20.200","dns1":"1.1.1.1","dns2":"8.8.8.8"}]}
EOF
cp /segapd-dist/segapd-x86_64 /usr/sbin/segapd
chmod 755 /usr/sbin/segapd
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

say "== 1.106.6 on the SegAP storage (the SD card)"
install_ts 1.106.6 /mnt/segap/segap/tailscale && echo 1.106.6 > /mnt/segap/segap/tailscale/version
run_segapd
info=$(ctl ts_info)
if [ "$(echo "$info" | jsonfilter -e '@.binary.version')" = 1.106.6 ] && [ "$(echo "$info" | jsonfilter -e '@.binary.set')" = true ] &&
	[ "$(echo "$info" | jsonfilter -e '@.binary.source')" = storage ] && [ "$(echo "$info" | jsonfilter -e '@.storage.fs')" = ext4 ]; then
	pass "ts_info: 1.106.6 from the storage (ext4 $(echo "$info" | jsonfilter -e '@.storage.device'), $(echo "$info" | jsonfilter -e '@.storage.freeMB') MB free), has \"tailscale set\""
else
	fail "ts_info" "$info"
fi
node_checks "1.106.6"
if uci -q show firewall.segap_t_g1 | grep -q "name='sgt1'" && ip rule | grep -q '^901:.*to 100.64.0.0/10 iif br-sg-g1 lookup 52'; then
	pass "the node's fw4 zone (sgt1) and the tailnet rule (901) are set up"
else
	fail "no node zone or tailnet rule" "$(ip rule)"
fi
if st '@.warnings[*]' | grep -q "router's own Tailscale isn't running"; then pass "warning: the router's own Tailscale isn't running"; else fail "no warning about the router's Tailscale"; fi
[ -s /mnt/segap/segap/ts/g1/tailscaled.state ] && pass "the node's state is on the storage (/mnt/segap/segap/ts/g1)" || fail "no state on the storage"
old=$(st '@.groups[0].ts.authUrl')
ctl ts_login '{"id":"g1"}' >/dev/null
waitfor 60 "ts_login: a fresh login link" sh -c "u=\$(segapd ctl status | jsonfilter -e '@.groups[0].ts.authUrl'); [ -n \"\$u\" ] && [ \"\$u\" != '$old' ]"

pid=$(cat /var/run/segap/ts/g1/pid)
kill -9 "$pid"
sleep 2
etc_same "1.106.6: after SIGKILL"
waitfor 30 "1.106.6: restarted after SIGKILL (backoff)" sh -c "p=\$(cat /var/run/segap/ts/g1/pid); [ -n \"\$p\" ] && [ \"\$p\" != $pid ] && [ -d /proc/\$p ]"
node_checks "1.106.6 after SIGKILL"
pid=$(cat /var/run/segap/ts/g1/pid)
kill -TERM "$pid"
sleep 3
etc_same "1.106.6: after SIGTERM (tailscaled's own clean-up ran)"
waitfor 40 "1.106.6: restarted after SIGTERM" sh -c "p=\$(cat /var/run/segap/ts/g1/pid); [ -n \"\$p\" ] && [ \"\$p\" != $pid ] && [ -d /proc/\$p ]"

# stop_checks <label>: SegAP's stop leaves nothing of the node.
stop_checks() {
	ctl stop >/dev/null
	sleep 1
	left=""
	ip netns list | grep -q '^sgts-' && left="$left netns"
	ip link show sg1 >/dev/null 2>&1 && left="$left sg1"
	ip rule | grep -qE '^9[0-9][0-9]:' && left="$left rules"
	ip route show table 60001 2>/dev/null | grep -q . && left="$left table"
	pgrep -f 'tailscaled --tun' >/dev/null && left="$left tailscaled"
	[ -e /var/run/segap/ts ] && left="$left rundir"
	[ "$(uci -q show firewall | md5sum)" = "$fw0" ] || left="$left firewall"
	if [ -z "$left" ]; then pass "$1: stop leaves no namespace, link, rule, table, process, run dir or fw4 section"; else fail "$1: left after stop:$left" "$(ip rule; ip netns list)"; fi
	etc_same "$1: after stop"
}
stop_checks "1.106.6"
kill "$SEGAPD" 2>/dev/null
wait "$SEGAPD" 2>/dev/null

if [ -f /p3/tailscale_1.32.3_amd64.tgz ]; then
	say "== 1.32.3 as the router's own Tailscale (GL's), state on flash"
	rm -rf /mnt/segap/segap /etc/segap/stopped
	sed -i 's/"tailscaleStorage":"\/mnt\/segap",//' /etc/segap/config.json
	install_ts 1.32.3 /usr/sbin
	run_segapd
	# tailscaled 1.32 can't start without iptables (GL's firmware has iptables-nft; this container has none yet):
	# segapd says so instead of only restarting it.
	waitfor 30 "1.32.3 without iptables: the node's error says it needs iptables-nft" sh -c \
		"segapd ctl status | jsonfilter -e '@.groups[0].ts.error' | grep -q 'needs iptables: opkg install iptables-nft'"
	if opkg install iptables-nft >>/tmp/opkg.log 2>&1; then pass "iptables-nft installed (as on GL's firmware)"; else fail "opkg install iptables-nft" "$(tail -n 3 /tmp/opkg.log)"; fi
	# The package added its own files to /etc (modules.d): the baseline moves with them.
	snap > /tmp/etc.0
	etc0=$(md5sum < /tmp/etc.0)
	ctl ts_restart '{"id":"g1"}' >/dev/null
	info=$(ctl ts_info)
	if [ "$(echo "$info" | jsonfilter -e '@.binary.version')" = 1.32.3 ] && [ "$(echo "$info" | jsonfilter -e '@.binary.set')" = false ] &&
		[ "$(echo "$info" | jsonfilter -e '@.binary.source')" = router ]; then
		pass "ts_info: 1.32.3 is the router's, without \"tailscale set\" (changes go through up --reset)"
	else
		fail "ts_info (1.32.3)" "$info"
	fi
	node_checks "1.32.3"
	if grep -q ' /var/run/segap/ts/g1/state ' "/proc/$(cat /var/run/segap/ts/g1/pid)/mountinfo" 2>/dev/null || [ -s /etc/segap/ts/g1/tailscaled.state ]; then
		pass "1.32.3: its state is on flash (/etc/segap/ts/g1, bound past the private /etc)"
	else
		fail "1.32.3: no state on flash" "$(ls -la /etc/segap/ts/g1 2>&1)"
	fi
	pid=$(cat /var/run/segap/ts/g1/pid)
	kill -TERM "$pid"
	sleep 3
	etc_same "1.32.3: after SIGTERM"
	stop_checks "1.32.3"
	kill "$SEGAPD" 2>/dev/null
fi

say ""
grep -E 'tailscale|exit ' /tmp/segapd.log | sed 's/^/        log: /' | tail -n 25
if [ $failed -gt 0 ]; then
	say "tailscale checks: $failed of $checks FAILED"
	exit 1
fi
say "tailscale checks: all $checks passed"
