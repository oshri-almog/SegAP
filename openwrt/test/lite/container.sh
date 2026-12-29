#!/bin/sh
# container.sh: runs inside the OpenWrt 22.03 x86-64 container (check-lite.sh starts it, --privileged), with
#   /eco          lua-eco built by build-eco.sh (2023-12-17 snapshot; a stand-in for the router's lua-eco package)
#   /dist         segap-lite_*_all.ipk;  /luci  luci-app-segap_*_all.ipk (optional)
#   /segap-test   openwrt/test;  /lite-src  openwrt/segap-lite/src;  /samples  segapd/testdata/samples
# It installs segap-lite with opkg, runs the real daemon (lua-eco) and checks: the local API the rpcd plugin uses
# (token, nc, uclient-fetch, ubus), apply / confirm / rollback, a real kernel bridge, nft table, ip rules and fw4
# zones, stop restoring UCI byte for byte, the management agent against a fake server (enroll, WebSocket,
# requests, telemetry), the daemon's RSS, and package removal.
# What a container can't have is stubbed and logged: netifd's ubus objects (the GL-MT1300's captured
# network.interface answers), `wifi reload` (no radios) and dnsmasq's init script (no procd).
set -u
T=/segap-test
failed=0
checks=0
say() { printf '%s\n' "$*"; }
pass() { checks=$((checks + 1)); say "  PASS  $1"; }
fail() { checks=$((checks + 1)); failed=$((failed + 1)); say "  FAIL  $1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/        | /'; }
check() { desc=$1; shift; if out=$("$@" 2>&1); then pass "$desc"; else fail "$desc" "$out"; fi; }
mkdir -p /var/lock /var/run/ubus /tmp/dnsmasq.d /etc/segap

say "== lua-eco (stand-in for the router's package: /usr/bin/eco, modules under /usr/local/lib/lua/5.3/eco)"
cp -a /eco/root/usr/local/. /usr/local/
mkdir -p /opt/eco-lib && cp -a /eco/lib/. /opt/eco-lib/
printf '#!/bin/sh\nLD_LIBRARY_PATH=/opt/eco-lib exec /usr/local/bin/eco "$@"\n' > /usr/bin/eco
chmod 755 /usr/bin/eco
check "eco runs Lua 5.3 with eco.socket, eco.ssl, eco.sys, eco.file, eco.dns" sh -c \
	"printf 'assert(_VERSION==\"Lua 5.3\") for _,m in ipairs({\"eco.socket\",\"eco.ssl\",\"eco.sys\",\"eco.file\",\"eco.time\",\"eco.bufio\",\"eco.dns\"}) do require(m) end print(\"ok\")' > /tmp/e.lua && /usr/bin/eco /tmp/e.lua | grep -qx ok"
D=/tmp/le
mkdir -p $D/c $D/d
printf 'Package: lua-eco\nVersion: 2023-12-17-test\nArchitecture: all\nInstalled-Size: 0\nDescription: stand-in for the test\n' > $D/c/control
(cd $D/c && tar -czf ../control.tar.gz ./control) && (cd $D/d && tar -czf ../data.tar.gz .) && echo 2.0 > $D/debian-binary
(cd $D && tar -czf /tmp/lua-eco_test_all.ipk ./debian-binary ./data.tar.gz ./control.tar.gz)

say "== packages"
ONLINE=0
opkg update >/tmp/opkg-update.log 2>&1 && ONLINE=1
IPK=$(ls /dist/segap-lite_*_all.ipk | head -n 1)
LUCI=$(ls /luci/luci-app-segap_*_all.ipk 2>/dev/null | head -n 1)
opkg install /tmp/lua-eco_test_all.ipk >/dev/null 2>&1
# The full edition installed (a stand-in package named segap): segap-lite refuses to go next to it.
printf 'Package: segap\nVersion: 9\nArchitecture: all\nInstalled-Size: 0\nDescription: stand-in\n' > $D/c/control
(cd $D/c && tar -czf ../control.tar.gz ./control) && (cd $D && tar -czf /tmp/segap_9_all.ipk ./debian-binary ./data.tar.gz ./control.tar.gz)
opkg install /tmp/segap_9_all.ipk >/dev/null 2>&1
check "segap-lite is refused next to the full edition (Conflicts: segap)" sh -c "! opkg install $IPK >/tmp/o.log 2>&1 && grep -qi conflict /tmp/o.log || { cat /tmp/o.log; opkg list-installed | grep segap; false; }"
opkg remove segap >/dev/null 2>&1
if [ $ONLINE = 1 ] && opkg install "$IPK" >/tmp/opkg.log 2>&1; then
	pass "opkg install $(basename "$IPK") (dependencies from the 22.03 feed)"
else
	opkg install --force-depends "$IPK" >/tmp/opkg.log 2>&1 && pass "opkg install --force-depends $(basename "$IPK") (offline)" ||
		fail "opkg install segap-lite" "$(cat /tmp/opkg.log)"
fi
check "files and modes: launcher, bundle, init script, hotplug scripts, /etc/segap 0700" sh -c '
	[ -x /usr/sbin/segapd ] && [ -s /usr/lib/segap-lite/segapd.tgz ] && [ -x /etc/init.d/segap ] && [ -f /etc/hotplug.d/net/30-segap ] &&
	[ -f /etc/hotplug.d/usb/32-segap ] && [ -x /usr/libexec/segap/fastcall.sh ] && [ -x /usr/libexec/segap/udhcpc.sh ] &&
	[ "$(ls -ld /etc/segap | cut -c1-10)" = drwx------ ]'
say "  installed: $(opkg files segap-lite | grep '^/' | while read -r f; do [ -f "$f" ] && wc -c < "$f"; done | awk '{s+=$1} END {print s}') bytes in files"
if [ -n "$LUCI" ]; then
	if [ $ONLINE = 1 ] && opkg install "$LUCI" >/tmp/opkg-luci.log 2>&1; then
		pass "luci-app-segap installs on segap-lite (Provides: segap)"
	else
		fail "luci-app-segap on segap-lite" "$(cat /tmp/opkg-luci.log)"
	fi
fi
check "segapd version (unpacked to RAM at its first run)" sh -c '/usr/sbin/segapd version | grep -qx "$(cat /usr/lib/segap-lite/version)" && [ -f "/tmp/segap-lite/$(cat /usr/lib/segap-lite/version)/segapd.lua" ]'

say "== the router (the GL-MT1300's /etc/config), stubs for netifd, wifi, dnsmasq"
for c in network wireless firewall dhcp; do cp "$T/fixtures/mt1300/etc/config/$c" /etc/config/$c; done
mkdir -p /tmp/lite-stubs
cat > /tmp/lite-stubs/ubus <<'EOF'
#!/bin/sh
echo "ubus $*" >> /tmp/stub-calls.log
case "$1 $2 $3" in
"call network.interface dump") cat /samples/mt1300-iface-dump.json; exit 0 ;;
esac
case "$1:$2" in
call:network.interface.*)
	f=/samples/mt1300-iface-${2#network.interface.}.json
	[ -f "$f" ] && { cat "$f"; exit 0; }
	echo "Command failed: Not found" >&2; exit 4 ;;
call:hostapd.*) echo "Command failed: Not found" >&2; exit 4 ;;
esac
exec /bin/ubus "$@"
EOF
printf '#!/bin/sh\necho "wifi $*" >> /tmp/stub-calls.log\n' > /tmp/lite-stubs/wifi
NFT=$(command -v nft)
cat > /tmp/lite-stubs/nft <<EOF
#!/bin/sh
[ -e /tmp/no-egress ] || exec $NFT "\$@"
[ "\$*" = "-f -" ] || exec $NFT "\$@"
in=\$(cat)
case "\$in" in *"hook egress"*) echo "Error: Could not process rule: Not supported" >&2; exit 1 ;; esac
printf '%s\n' "\$in" | $NFT -f -
EOF
chmod 755 /tmp/lite-stubs/*
cp /etc/init.d/dnsmasq /tmp/dnsmasq.init.orig 2>/dev/null
printf '#!/bin/sh\necho "dnsmasq $*" >> /tmp/stub-calls.log\n' > /etc/init.d/dnsmasq
chmod 755 /etc/init.d/dnsmasq
opkg list-installed | grep -q '^ip-full ' || say "  note: ip-full is not installed (offline?)"
# The uplink the captured answers name (wan: 192.168.112.101/24, gateway .1), as a dummy interface.
ip link add wan type dummy 2>/dev/null && ip addr add 192.168.112.101/24 dev wan && ip link set wan up
/sbin/ubusd -s /var/run/ubus/ubus.sock >/dev/null 2>&1 &
sleep 1
[ -x /sbin/rpcd ] && /sbin/rpcd -s /var/run/ubus/ubus.sock -t 30 >/dev/null 2>&1 &
sleep 1

snapshot() { for c in network wireless firewall dhcp; do uci -q show $c; done; ip -4 rule show; nft list tables; ls /tmp/dnsmasq.d; ip -br link | grep -c br-sg; }
fw4 start >/tmp/fw4-start.log 2>&1 || say "  note: fw4 start: $(cat /tmp/fw4-start.log)"
snapshot > /tmp/before.txt

say "== without the daemon"
check "ctl status: running false, edition lite" sh -c "/usr/sbin/segapd ctl status | grep -q '\"running\":false' && /usr/sbin/segapd ctl status | grep -q '\"edition\":\"lite\"'"
check "ctl ts_info: not available in segap-lite" sh -c "/usr/sbin/segapd ctl ts_info; [ \$? = 1 ] && /usr/sbin/segapd ctl ts_info | grep -q 'not available in segap-lite'"

say "== the daemon"
rm -f /etc/segap/config.json /etc/segap/stopped /tmp/stub-calls.log
PATH=/tmp/lite-stubs:$PATH /usr/sbin/segapd run >/tmp/segapd.log 2>&1 &
i=0
while [ ! -s /var/run/segapd/token ] && [ $i -lt 20 ]; do sleep 1; i=$((i + 1)); done
DPID=$(pgrep -f 'segapd.lua run' | head -n 1)
check "the daemon runs and wrote its token (0600 in a 0700 dir), port 7380, socket" sh -c '[ -s /var/run/segapd/token ] && [ "$(ls -l /var/run/segapd/token | cut -c1-10)" = -rw------- ] && [ "$(ls -ld /var/run/segapd | cut -c1-10)" = drwx------ ] && [ "$(cat /var/run/segapd/port)" = 7380 ] && [ -S /var/run/segapd.sock ]'
check "listens on 127.0.0.1:7380 only" sh -c 'grep -q "0100007F:1CD4 00000000:0000 0A" /proc/net/tcp && ! grep -q ":1CD4 00000000:0000 0A" /proc/net/tcp6 2>/dev/null'
check "the default config was created, SegAP stays stopped" sh -c "[ -s /etc/segap/config.json ] && [ -f /etc/segap/stopped ] && [ \"\$(ls -l /etc/segap/config.json | cut -c1-10)\" = -rw------- ]"
RSS0=$(grep VmRSS /proc/$DPID/status | awk '{print $2}')
tok=$(cat /var/run/segapd/token)
nc_req() { printf 'POST /ctl/%s HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Length: %s\r\n\r\n%s' "$1" "${#2}" "$2" | /bin/busybox nc 127.0.0.1 7380; }
out=$(nc_req status "{\"token\":\"$tok\",\"params\":null}")
if printf '%s' "$out" | head -n 1 | grep -q '^HTTP/1.1 200' && printf '%s' "$out" | tr -d '\r' | sed '1,/^$/d' | jsonfilter -e '@.result.state' | grep -qx stopped; then
	pass "nc: token in the body, 200 and {result}"
else
	fail "nc request" "$out"
fi
out=$(nc_req status '{"token":"0123456789abcdef0123456789abcdef","params":null}')
printf '%s' "$out" | head -n 1 | grep -q '^HTTP/1.1 403' && pass "a wrong token: 403" || fail "wrong token" "$out"
out=$(printf 'POST /status HTTP/1.0\r\nX-Segapd-Token: %s\r\nContent-Length: 0\r\n\r\n' "$tok" | /bin/busybox nc 127.0.0.1 7380)
printf '%s' "$out" | head -n 1 | grep -q '^HTTP/1.1 404' && pass "another path: 404" || fail "404" "$out"
check "the token in the X-Segapd-Token header, params in the body" sh -c "printf 'POST /ctl/logs HTTP/1.0\r\nX-Segapd-Token: $tok\r\nContent-Length: 12\r\n\r\n{\"lines\":50}' | /bin/busybox nc 127.0.0.1 7380 | grep -q 'local API on http://127.0.0.1:7380'"
printf '{"token":"%s","params":{}}' "$tok" > /tmp/req.json
check "uclient-fetch (the plugin's second choice)" sh -c "uclient-fetch -q -O - --post-file=/tmp/req.json http://127.0.0.1:7380/ctl/usb_status | jsonfilter -e '@.result.running' | grep -qx false"
check "the unix socket: segapd ctl config-get" sh -c "/usr/sbin/segapd ctl config-get | jsonfilter -e '@.config.ssid' | grep -qx SegAP"
check "fastcall.sh: port_hotplug through the local API" sh -c "[ \"\$(/usr/libexec/segap/fastcall.sh port_hotplug '{\"action\":\"add\",\"device\":\"segap-2g-v1\"}')\" = '{\"result\":{\"ok\":true}}' ]"
if [ -n "$LUCI" ] && [ -x /sbin/rpcd ]; then
	check "ubus call segap status (the rpcd plugin, through nc)" sh -c "ubus call segap status | jsonfilter -e '@.edition' | grep -qx lite"
	check "ubus call segap ts_info: the lite error" sh -c "ubus call segap ts_info | jsonfilter -e '@.error' | grep -q 'not available in segap-lite'"
	check "ubus call segap mgmt_status: not enrolled" sh -c "ubus call segap mgmt_status | jsonfilter -e '@.phase' | grep -qx off"
fi

say "== apply, confirm, rollback (a real bridge, nft table, ip rules, fw4 zones)"
cfg1=$(/usr/sbin/segapd ctl config-get | jsonfilter -e '@.config')
printf '{"config":%s,"rollbackS":60}' "$cfg1" > /tmp/apply1.json
res=$(/usr/sbin/segapd ctl apply < /tmp/apply1.json)
tok1=$(printf '%s' "$res" | jsonfilter -e '@.token')
if [ -n "$tok1" ]; then pass "apply: ok and a token"; else fail "apply" "$res
$(tail -n 20 /tmp/segapd.log)"; fi
check "the bridges with the gateways (kernel)" sh -c "ip -4 addr show br-sg-g1 | grep -q 'inet 192.168.10.1/24' && ip -4 addr show br-sg-g2 | grep -q 'inet 192.168.20.1/24' && cat /proc/sys/net/ipv6/conf/br-sg-g1/disable_ipv6 | grep -qx 1"
check "UCI: segap_* Wi-Fi sections, radio0 settings, fw4 zones" sh -c "uci -q show wireless.segap_ap_2g.ssid | grep -q SegAP && uci -q show wireless.segap_s_2g_2.vid | grep -q 2 && uci -q show firewall.segap_z_g1.device | grep -q br-sg-g1"
check "nft: table inet segap loaded, fw4's ruleset has the zones" sh -c "nft list table inet segap | grep -q 'set ok_g1' && nft list ruleset | grep -q 'br-sg-g1'"
check "the dnsmasq drop-in (0644) and a dnsmasq restart" sh -c "grep -q 'dhcp-range=set:sg-g1,192.168.10.100,192.168.10.200,255.255.255.0,12h' /tmp/dnsmasq.d/segap.conf && [ \"\$(ls -l /tmp/dnsmasq.d/segap.conf | cut -c1-10)\" = -rw-r--r-- ] && grep -q 'dnsmasq restart' /tmp/stub-calls.log"
check "wifi reload radio0 only (radio1 carries the Wi-Fi uplink: left alone)" sh -c "grep -q '^wifi reload radio0' /tmp/stub-calls.log && ! grep -q 'wifi reload radio1' /tmp/stub-calls.log"
check "no netifd reload, no ifup, no network restart" sh -c "! grep -q 'network reload\|ifup\|/etc/init.d/network' /tmp/stub-calls.log /tmp/segapd.log"
check "pending.json until confirm; confirm keeps it" sh -c "[ -f /etc/segap/pending.json ] && /usr/sbin/segapd ctl confirm '{\"token\":\"$tok1\"}' | grep -q '\"ok\":true' && [ ! -f /etc/segap/pending.json ]"

say "== devices of one network kept apart (a stand-in for hostapd's port, this kernel's filter)"
event() { ACTION=add DEVICENAME=segap-2g-v$1 INTERFACE=segap-2g-v$1 sh -c '. /etc/hotplug.d/net/30-segap'; }
port_up() { # segapd is called in the background: until it has attached the port
	ip link add segap-2g-v$1 type dummy && event $1 || return 1
	i=0; while [ ! -e /sys/class/net/br-sg-g$1/brif/segap-2g-v$1 ] && [ $i -lt 10 ]; do sleep 1; i=$((i + 1)); done
	sleep 1
}
filtered() { { tc filter show dev segap-2g-v$1 egress 2>/dev/null; nft list chain netdev segap segap-2g-v$1 2>/dev/null; } | grep -q drop; }
port_is() { [ "$(cat /sys/class/net/segap-2g-v$1/brport/hairpin_mode)$(cat /sys/class/net/segap-2g-v$1/brport/isolated)" = "$2" ]; }
if port_up 1 && port_up 2; then
	if filtered 2 && port_is 2 01 && [ -e /sys/class/net/br-sg-g2/brif/segap-2g-v2 ]; then pass "Guest (off): filter, isolated, no hairpin, in its bridge"
	else fail "Guest's port" "$(nft list table netdev segap; tail -n 20 /tmp/segapd.log)"; fi
	if ! filtered 1 && port_is 1 00; then pass "Home (on): no filter, not isolated, no hairpin"; else fail "Home's port" "$(tail -n 20 /tmp/segapd.log)"; fi
	check "no warning about it" sh -c "! /usr/sbin/segapd ctl status | grep -q 'not kept apart'"
	ip link del segap-2g-v2 && port_up 2
	if filtered 2 && port_is 2 01; then pass "a new port after a restart of hostapd: the filter again"; else fail "the new port" "$(tail -n 20 /tmp/segapd.log)"; fi
	ip link del segap-2g-v1; ip link del segap-2g-v2
	# segapd is busy (an apply), and a port's event comes before the others': the filter waits for neither.
	kill -STOP "$DPID"
	ip link add segap-2g-v1 type dummy; ip link add segap-2g-v2 type dummy
	t0=$(cut -d. -f1 /proc/uptime); event 1; t1=$(cut -d. -f1 /proc/uptime)
	if [ $((t1 - t0)) -le 3 ] && filtered 2 && ! filtered 1; then pass "a busy segapd: one event filters every port that needs it, and doesn't wait"
	else fail "one event, a busy segapd" "after $((t1 - t0)) s: $(nft list table netdev segap)"; fi
	kill -CONT "$DPID"; sleep 1
	ip link del segap-2g-v1; ip link del segap-2g-v2
	# A plain OpenWrt 22.03: no tc, and a kernel without nftables' egress (a stand-in for nft that says so).
	touch /tmp/no-egress
	ip link add segap-2g-v2 type dummy
	i=0
	while ! /usr/sbin/segapd ctl status | grep -q 'not kept apart' && [ $i -lt 20 ]; do sleep 1; i=$((i + 1)); done
	if command -v tc >/dev/null; then say "  SKIP  without tc: it is installed here"
	else check "without tc the network runs, and the status names the network and the package" sh -c \
		"[ -e /sys/class/net/br-sg-g2/brif/segap-2g-v2 ] && /usr/sbin/segapd ctl status | grep -q 'Guest: its devices are not kept apart.*opkg install tc-tiny' && /usr/sbin/segapd ctl status | grep -q '\"notSeparated\":true' || { /usr/sbin/segapd ctl status; tail -n 20 /tmp/segapd.log; false; }"
	fi
	rm -f /tmp/no-egress
	i=0
	while /usr/sbin/segapd ctl status | grep -q 'not kept apart' && [ $i -lt 45 ]; do sleep 1; i=$((i + 1)); done
	if filtered 2; then pass "once it is possible the filter is set and the warning goes (after $i s)"; else fail "the retry" "$(tail -n 20 /tmp/segapd.log)"; fi
	ip link del segap-2g-v2
else
	fail "dummy ports"
fi
RSS1=$(grep VmRSS /proc/$DPID/status | awk '{print $2}')
# A second apply (SSID and network 2 pinned to wan) with a 4 s rollback, not confirmed.
printf '%s' "$cfg1" | sed 's/"ssid": *"SegAP", *"staticLeases"/"ssid":"Changed","staticLeases"/' > /tmp/cfg2.json
cfg2=$(cat /tmp/cfg2.json | sed 's/"id": *"g2",/"id":"g2","uplink":"wan",/')
printf '{"config":%s,"rollbackS":4}' "$cfg2" > /tmp/apply2.json
res=$(/usr/sbin/segapd ctl apply < /tmp/apply2.json)
printf '%s' "$res" | grep -q token || say "  apply 2: $res"
tok2=$(printf '%s' "$res" | jsonfilter -e '@.token')
check "apply 2: the new SSID, network 2 pinned to wan (rules 942/962, table 61102)" sh -c "[ -n '$tok2' ] && uci -q get wireless.segap_ap_2g.ssid | grep -qx Changed && ip -4 rule show | grep -q '^962:.*iif br-sg-g2 lookup 61102' && ip -4 route show table 61102 | grep -q 'default via 192.168.112.1 dev wan' || { uci -q get wireless.segap_ap_2g.ssid; ip -4 rule show; ip -4 route show table 61102; tail -n 30 /tmp/segapd.log; false; }"
sleep 7
check "no confirm within 4 s: rolled back (SSID, rules, table)" sh -c "uci -q get wireless.segap_ap_2g.ssid | grep -qx SegAP && ! ip -4 rule show | grep -q '^962:' && [ -z \"\$(ip -4 route show table 61102 2>/dev/null)\" ] && ! grep -q Changed /etc/segap/config.json"
check "a late confirm: too late" sh -c "/usr/sbin/segapd ctl confirm '{\"token\":\"$tok2\"}' | grep -q 'too late: that change was rolled back'"
check "validate: problems with {path, message}" sh -c "/usr/sbin/segapd ctl validate '{\"config\":{\"ssid\":\"\",\"groups\":[]}}' | jsonfilter -e '@.problems[*].path' | grep -qx ssid"
check "status: running, two networks, warnings" sh -c "/usr/sbin/segapd ctl status | jsonfilter -e '@.state' | grep -qx running && [ \"\$(/usr/sbin/segapd ctl status | jsonfilter -e '@.groups[*].id' | wc -l)\" = 2 ]"
check "usb_link_save (no board on USB): saved, status lists it" sh -c "/usr/sbin/segapd ctl usb_link_save '{\"link\":{\"id\":\"u1\",\"name\":\"Board\",\"serial\":\"0e5ea100dd60\",\"mode\":\"RC32_ROUTER\"}}' | grep -q '\"ok\":true' && /usr/sbin/segapd ctl usb_status | jsonfilter -e '@.links[0].state' | grep -qx absent"
check "usb_link_delete" sh -c "/usr/sbin/segapd ctl usb_link_delete '{\"id\":\"u1\"}' | grep -q '\"ok\":true'"

say "== the management agent (a fake server on lua-eco: plain HTTP)"
/usr/bin/eco "$T/lite/fake-mgmt.lua" /lite-src >/tmp/fake-mgmt.out 2>&1 &
FPID=$!
sleep 1
[ -s /tmp/fake-mgmt.log ] || say "  fake server: $(cat /tmp/fake-mgmt.out)"
sleep 1
check "mgmt_enroll: an unreachable server" sh -c "/usr/sbin/segapd ctl mgmt_enroll '{\"serverUrl\":\"http://127.0.0.1:1\",\"code\":\"K7Q2-M9XD-4H\"}' | grep -q \"Can't reach 127.0.0.1\" && [ ! -e /etc/segap/mgmt.json ]"
check "mgmt_enroll: a refused code" sh -c "/usr/sbin/segapd ctl mgmt_enroll '{\"serverUrl\":\"http://127.0.0.1:18080\",\"code\":\"BADCODE\"}' | grep -q 'unknown, already used or expired'"
check "mgmt_enroll: enrolled (mgmt.json 0600, no token in the answer)" sh -c "/usr/sbin/segapd ctl mgmt_enroll '{\"serverUrl\":\"http://127.0.0.1:18080\",\"code\":\"K7Q2-M9XD-4H\"}' | grep -q '\"deviceId\":\"dev-1\"' && [ \"\$(ls -l /etc/segap/mgmt.json | cut -c1-10)\" = -rw------- ] && ! /usr/sbin/segapd ctl mgmt_status | grep -q tok-abc"
i=0
while ! grep -q '"op":"node.confirm.cancel"' /tmp/fake-mgmt.log 2>/dev/null && [ $i -lt 30 ]; do sleep 1; i=$((i + 1)); done
sleep 6
L=/tmp/fake-mgmt.log
check "enroll body: platform openwrt, appCode 0, no android" sh -c "grep '\"kind\":\"enroll\"' $L | grep -q '\"platform\":\"openwrt\"' && grep '\"kind\":\"enroll\"' $L | grep -q '\"appCode\":0' && ! grep '\"kind\":\"enroll\"' $L | grep -q android"
check "hello: caps without tailscale-nodes, with config and watch" sh -c "grep '\"kind\":\"hello\"' $L | grep -q '\"watch\"' && ! grep '\"kind\":\"hello\"' $L | grep -q tailscale-nodes"
check "mgmt_status: connected" sh -c "/usr/sbin/segapd ctl mgmt_status | jsonfilter -e '@.phase' | grep -qx connected"
check "config.get answered with the config and its rev" sh -c "grep '\"id\":\"r1\"' $L | grep -q '\"ok\":true'"
check "config.put applied the server's SSID and was confirmed by ping/pong" sh -c "grep '\"id\":\"r2\"' $L | grep -q '\"ok\":true' && grep -q '\"kind\":\"ping\",\"data\":\"confirm-' $L && uci -q get wireless.segap_ap_2g.ssid | grep -qx FromServer && [ ! -f /etc/segap/pending.json ]"
check "config.put refused: code invalid, details a list of strings" sh -c "grep '\"id\":\"r3\"' $L | grep -q '\"code\":\"invalid\"' && grep '\"id\":\"r3\"' $L | grep -q '\"details\":\[\"Network name is empty\"'"
check "ts.authkey: unavailable on lite; the key never logged" sh -c "grep '\"id\":\"r4\"' $L | grep -q '\"code\":\"unavailable\"' && ! grep -q tskey-auth-secret /tmp/segapd.log && ! /usr/sbin/segapd ctl logs '{\"lines\":1000}' | grep -q tskey-auth-secret"
check "an unknown op: unknown_op" sh -c "grep '\"id\":\"r5\"' $L | grep -q '\"code\":\"unknown_op\"'"
check "status.get and tel: phone, rc32, router, uplinks, ts: []" sh -c "grep '\"id\":\"r6\"' $L | grep -q '\"engine\":{\"state\":\"RUNNING\"' && grep '\"kind\":\"tel\"' $L | head -n 1 | grep -q '\"ts\":\[\]' && grep '\"kind\":\"tel\"' $L | head -n 1 | grep -q '\"uplinks\":\[{\"name\":\"wan\"'"
check "HaLowRouter 1.10: caps node.tunnel, node.confirm, node.blob" sh -c "grep '\"kind\":\"hello\"' $L | grep -q '\"node.tunnel\",\"node.confirm\",\"node.blob\"'"
check "node.blob.put: complete (SHA-256 checked); node.blob.drop" sh -c "grep '\"id\":\"r8\"' $L | grep -q '\"complete\":true' && grep '\"id\":\"r9\"' $L | grep -q '\"dropped\":true' && [ -z \"\$(ls /tmp/segap-blobs 2>/dev/null)\" ]"
check "node.confirm.arm with a board not on USB: invalid; cancel: never held" sh -c "grep '\"id\":\"r10\"' $L | grep -q '\"code\":\"invalid\"' && grep '\"id\":\"r11\"' $L | grep -q '\"delivered\":null'"
check "config.changed is not sent for the server's own change" sh -c "! grep -q 'config.changed' $L"
/usr/sbin/segapd ctl apply < /tmp/apply1.json > /dev/null
sleep 5
check "a change on the router (LuCI's apply): config.changed sent" sh -c "grep -q '\"kind\":\"evt\".*config.changed' $L"
check "mgmt_disconnect, mgmt_remove" sh -c "/usr/sbin/segapd ctl mgmt_disconnect | grep -q ok && /usr/sbin/segapd ctl mgmt_status | jsonfilter -e '@.phase' | grep -qx paused && /usr/sbin/segapd ctl mgmt_remove | grep -q ok && [ ! -e /etc/segap/mgmt.json ]"
kill $FPID 2>/dev/null
RSS2=$(grep VmRSS /proc/$DPID/status | awk '{print $2}')
HWM=$(grep VmHWM /proc/$DPID/status | awk '{print $2}')

say "== stop"
/usr/sbin/segapd ctl confirm "{\"token\":\"$(jsonfilter -i /etc/segap/pending.json -e '@.token' 2>/dev/null)\"}" >/dev/null 2>&1
PATH=/tmp/lite-stubs:$PATH /usr/sbin/segapd stop
snapshot > /tmp/after.txt
if cmp -s /tmp/before.txt /tmp/after.txt; then
	pass "segapd stop: UCI (network, wireless, firewall, dhcp), ip rules, nft tables, dnsmasq drop-in, bridges as before"
else
	fail "stop restores everything" "$(cmp /tmp/before.txt /tmp/after.txt; echo '--- before only:'; grep -vxFf /tmp/after.txt /tmp/before.txt; echo '--- after only:'; grep -vxFf /tmp/before.txt /tmp/after.txt; echo "--- lines 90-100:"; sed -n 90,100p /tmp/before.txt; echo "--- after:"; sed -n 90,100p /tmp/after.txt)"
fi
check "stop is no-op the second time" sh -c "PATH=/tmp/lite-stubs:\$PATH /usr/sbin/segapd stop"
kill "$DPID"
sleep 1
check "SIGTERM: the daemon exits, the token and socket go" sh -c "! kill -0 $DPID 2>/dev/null && [ ! -e /var/run/segapd/token ] && [ ! -e /var/run/segapd.sock ]"
check "no daemon: ctl status answers running false" sh -c "/usr/sbin/segapd ctl status | grep -q '\"running\":false'"

say "== RSS of the daemon (VmRSS, kB): idle $RSS0, after apply $RSS1, with the agent connected $RSS2 (peak $HWM)"
say "   (x86-64 musl; Lua 5.3 + lua-eco; on MIPS expect about the same: the heap dominates)"

say "== removal"
[ -f /tmp/dnsmasq.init.orig ] && cp /tmp/dnsmasq.init.orig /etc/init.d/dnsmasq
[ -n "$LUCI" ] && opkg remove luci-app-segap >/dev/null 2>&1
check "opkg remove segap-lite: files gone, the RAM copy gone" sh -c "opkg remove segap-lite >/tmp/rm.log 2>&1; cat /tmp/rm.log; ls -d /usr/sbin/segapd /usr/lib/segap-lite /tmp/segap-lite 2>/dev/null; [ ! -e /usr/sbin/segapd ] && [ ! -e /usr/lib/segap-lite ] && [ ! -e /tmp/segap-lite ]"
say "lite container checks: $((checks - failed)) passed, $failed failed"
[ $failed = 0 ]
