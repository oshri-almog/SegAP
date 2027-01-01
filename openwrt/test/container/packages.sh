#!/bin/sh
# packages.sh: runs inside the OpenWrt 22.03 x86_64 container (check-packages.sh starts it), with the built
# packages in /dist and test/ in /segap-test. Installs them with opkg as on a router and checks:
#   files and modes, the maintainer scripts, the init script (procd's JSON, stop), the hotplug script, the rpcd
#   plugin through ubus (every method, errors, time-out), the ACL (read-only vs. read-write logins), then removal.
# segapd itself is mips/mipsel and can't run here: after installing, /usr/sbin/segapd is replaced by
# test/stub/segapd, which answers like segapd (canned JSON) and logs its calls to /tmp/segapd-stub/calls.log.
# Leaves ubusd, rpcd and uhttpd (LuCI on port 80, root password "segap-test") running when KEEP_RUNNING=1.
set -u

T=/segap-test
STUB_LOG=/tmp/segapd-stub/calls.log
failed=0
checks=0
FORCED=""

say() { printf '%s\n' "$*"; }
pass() { checks=$((checks + 1)); say "  PASS  $1"; }
fail() { checks=$((checks + 1)); failed=$((failed + 1)); say "  FAIL  $1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/        | /'; }
check() { desc=$1; shift; if out=$("$@" 2>&1); then pass "$desc"; else fail "$desc" "$out"; fi; }

# mode_of <path>: its permission bits in octal (this busybox has no stat)
mode_of() {
	p=$(ls -ld "$1" 2>/dev/null | cut -c2-10)
	[ -n "$p" ] || return 0
	o=""
	for i in 1 4 7; do
		t=$(printf '%s' "$p" | cut -c$i-$((i + 2)))
		v=0
		case $t in r??) v=$((v + 4)) ;; esac
		case $t in ?w?) v=$((v + 2)) ;; esac
		case $t in ??x | ??s | ??t) v=$((v + 1)) ;; esac
		o=$o$v
	done
	printf '%s\n' "$o"
}
# elf_is <file> <first 6 bytes hex> <e_machine hex as stored>: 32-bit LE MIPS is 7f454c460101 / 0800,
# big-endian MIPS 7f454c460102 / 0008.
elf_is() {
	h=$(hexdump -n 20 -e '20/1 "%02x"' "$1" 2>/dev/null)
	[ "$(echo "$h" | cut -c1-12)" = "$2" ] && [ "$(echo "$h" | cut -c37-40)" = "$3" ] || { echo "ELF header: $h"; return 1; }
}
expect_mode() {
	m=$(mode_of "$1")
	if [ "$m" = "$2" ]; then pass "$1 is $2"; else fail "$1 is ${m:-missing}, expected $2"; fi
}

mkdir -p /var/lock /var/run/ubus /tmp/luci-sessions

say "== feeds"
if opkg update >/tmp/opkg-update.log 2>&1; then
	ONLINE=1
	say "  opkg update: OK (dependencies come from the 22.03 feeds)"
else
	ONLINE=0
	say "  opkg update failed (no network?): installing with --force-depends"
fi

SEGAP_IPK=$(ls /dist/segap_*_mipsel_24kc.ipk 2>/dev/null | head -n 1)
LUCI_IPK=$(ls /dist/luci-app-segap_*_all.ipk 2>/dev/null | head -n 1)
[ -n "$LUCI_IPK" ] || { say "no luci-app-segap ipk in /dist: run package/build.sh"; exit 1; }

# install <ipk> [opkg options]: dependencies from the feed; what the image and its feed lack (wpad on x86 has
# no radio but exists in the feed; nothing should be missing) is forced and listed.
install_pkg() {
	ipk=$1; shift
	if [ "$ONLINE" = 1 ] && opkg install "$@" "$ipk" >/tmp/opkg-install.log 2>&1; then
		pass "opkg install $(basename "$ipk")"
		return 0
	fi
	missing=$(sed -n 's/.*cannot find dependency \([^ ]*\) for.*/\1/p; s/.*Cannot satisfy the following dependencies for.*//p' /tmp/opkg-install.log | sort -u | tr '\n' ' ')
	if opkg install --force-depends "$@" "$ipk" >/tmp/opkg-install.log 2>&1; then
		FORCED="$FORCED $missing"
		pass "opkg install --force-depends $(basename "$ipk") (forced: ${missing:-see log})"
		return 0
	fi
	fail "opkg install $(basename "$ipk")" "$(cat /tmp/opkg-install.log)"
	return 1
}

say "== install"
# opkg's --add-arch replaces the configured list: name them all, mipsel_24kc included.
ARCHS="--add-arch all:1 --add-arch noarch:1 --add-arch x86_64:10 --add-arch mipsel_24kc:20"
installed() { opkg list-installed $ARCHS 2>/dev/null | sed -n 's/^\([^ ]*\) - .*/\1/p' | sort; }
installed > /tmp/pkgs.before
if [ -n "$SEGAP_IPK" ]; then
	# The x86 container takes the mipsel package as files (its binary can't run here).
	install_pkg "$SEGAP_IPK" $ARCHS || exit 1
	say "  $(sed -n 's/^Depends: //p' /usr/lib/opkg/info/segap.control)"
else
	fail "no segap_*_mipsel_24kc.ipk in /dist (segapd not built yet?): luci-app-segap is installed without it"
fi
install_pkg "$LUCI_IPK" $ARCHS || exit 1
installed > /tmp/pkgs.after
say "  installed with them: $(grep -vxFf /tmp/pkgs.before /tmp/pkgs.after | grep -v '^segap$\|^luci-app-segap$' | tr '\n' ' ')"

say "== files and modes"
MIPS_IPK=$(ls /dist/segap_*_mips_24kc.ipk 2>/dev/null | head -n 1)
if [ -n "$MIPS_IPK" ]; then
	rm -rf /tmp/mips && mkdir -p /tmp/mips && tar -xzf "$MIPS_IPK" -C /tmp/mips && tar -xzf /tmp/mips/data.tar.gz -C /tmp/mips ./usr/sbin/segapd
	check "$(basename "$MIPS_IPK"): segapd is a 32-bit big-endian MIPS ELF" elf_is /tmp/mips/usr/sbin/segapd 7f454c460102 0008
	check "$(basename "$MIPS_IPK"): control says mips_24kc" sh -c "tar -xzOf /tmp/mips/control.tar.gz ./control | grep -qx 'Architecture: mips_24kc'"
else
	say "  (no segap_*_mips_24kc.ipk to check)"
fi
if [ -n "$SEGAP_IPK" ]; then
	expect_mode /usr/sbin/segapd 755
	expect_mode /etc/init.d/segap 755
	expect_mode /etc/hotplug.d/net/30-segap 644
	expect_mode /etc/hotplug.d/usb/32-segap 644
	expect_mode /usr/libexec/segap/udhcpc.sh 755
	expect_mode /usr/libexec/segap/fastcall.sh 755
	expect_mode /lib/upgrade/keep.d/segap 644
	expect_mode /etc/segap 700
	check "segapd is a 32-bit little-endian MIPS ELF" elf_is /usr/sbin/segapd 7f454c460101 0800
	check "conffiles lists /etc/segap/config.json" grep -qx /etc/segap/config.json /usr/lib/opkg/info/segap.conffiles
	check "postinst enabled the service (S99/K10 links)" sh -c '[ -L /etc/rc.d/S99segap ] && [ -L /etc/rc.d/K10segap ]'
	check "no config was created at install (nothing starts before setup)" sh -c '[ ! -e /etc/segap/config.json ]'
	for s in /etc/init.d/segap /etc/hotplug.d/net/30-segap /etc/hotplug.d/usb/32-segap /usr/libexec/segap/udhcpc.sh /usr/libexec/segap/fastcall.sh /usr/lib/opkg/info/segap.postinst /usr/lib/opkg/info/segap.prerm; do
		check "sh -n $s" sh -n "$s"
	done
	check "no CR in the scripts" sh -c '! grep -l "$(printf "\r")" /etc/init.d/segap /etc/hotplug.d/net/30-segap /etc/hotplug.d/usb/32-segap /usr/libexec/segap/udhcpc.sh /usr/lib/opkg/info/segap.postinst /usr/lib/opkg/info/segap.prerm'
fi
for f in /usr/share/rpcd/ucode/segap.uc /usr/share/rpcd/acl.d/luci-app-segap.json /usr/share/luci/menu.d/luci-app-segap.json \
	/www/luci-static/resources/segap/qr.js /www/luci-static/resources/segap/common.js /www/luci-static/resources/view/segap/status.js \
	/www/luci-static/resources/view/segap/networks.js /www/luci-static/resources/view/segap/wifi.js \
	/www/luci-static/resources/view/segap/usb.js \
	/www/luci-static/resources/view/segap/fixedips.js /www/luci-static/resources/view/segap/logs.js; do
	expect_mode "$f" 644
done
check "sh -n luci-app-segap postinst/postrm" sh -c 'sh -n /usr/lib/opkg/info/luci-app-segap.postinst && sh -n /usr/lib/opkg/info/luci-app-segap.postrm'
check "menu JSON parses (jsonfilter)" jsonfilter -i /usr/share/luci/menu.d/luci-app-segap.json -e '@["admin/services/segap"].title'
check "ACL JSON parses (jsonfilter)" jsonfilter -i /usr/share/rpcd/acl.d/luci-app-segap.json -e '@["luci-app-segap"].read.ubus.segap'
check "ucode compiles the rpcd plugin" ucode -c -o /tmp/segap.ucb /usr/share/rpcd/ucode/segap.uc

# The stub stands in for the mips binary from here on.
mkdir -p /usr/share/segap-stub
cp "$T/stub/data/"*.json /usr/share/segap-stub/
sed 's/\r$//' "$T/stub/segapd" > /usr/sbin/segapd
chmod 755 /usr/sbin/segapd
rm -rf /tmp/segapd-stub

say "== init script"
if [ -n "$SEGAP_IPK" ]; then
	/sbin/ubusd -s /var/run/ubus/ubus.sock >/dev/null 2>&1 &
	sleep 1
	# Without procd, PROCD_DEBUG=1 makes procd.sh print the service JSON it would send.
	json=$(PROCD_DEBUG=1 /etc/init.d/segap start 2>&1 | grep '^{' | head -n 1)
	cmd=$(printf '%s' "$json" | jsonfilter -e '@.instances.segapd.command' 2>/dev/null | tr -d ' \n\t')
	resp=$(printf '%s' "$json" | jsonfilter -e '@.instances.segapd.respawn' 2>/dev/null | tr -d ' \n\t')
	if [ "$cmd" = '["\/usr\/sbin\/segapd","run"]' ] || [ "$cmd" = '["/usr/sbin/segapd","run"]' ]; then
		pass "start_service: procd instance runs /usr/sbin/segapd run (respawn $resp)"
	else
		fail "start_service: unexpected procd JSON" "$json"
	fi
	/etc/init.d/segap stop >/dev/null 2>&1
	check "stop_service runs segapd stop" grep -q '^stop' "$STUB_LOG"

	say "== hotplug script"
	rm -f "$STUB_LOG"
	hp() { env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin ACTION="$1" DEVICENAME="$2" INTERFACE="$2" sh -c '. /etc/hotplug.d/net/30-segap'; }
	hp add wlan0-v1
	check "no segapd call while segapd isn't running (no socket)" sh -c "[ ! -s $STUB_LOG ]"
	/sbin/ubusd -s /var/run/segapd.sock >/dev/null 2>&1 &   # any unix socket will do
	SOCK_PID=$!
	sleep 1
	hp add wlan0-v1; hp add wlan1-v8; hp add wlan0; hp remove wlan0-v1; hp add br-sg-g1
	sleep 1 # segapd is called in the background
	calls=$(grep -c '^hotplug' "$STUB_LOG" 2>/dev/null)
	if [ "$calls" = 2 ] && grep -q 'hotplug ACTION=add DEVICENAME=wlan0-v1' "$STUB_LOG" && grep -q 'DEVICENAME=wlan1-v8' "$STUB_LOG"; then
		pass "segapd hotplug runs for add of wlan*-v<n> only (2 of 5 events)"
	else
		fail "hotplug calls" "$(cat "$STUB_LOG" 2>/dev/null)"
	fi
	# The filter of a network whose devices must not see each other, set by the script itself (a stand-in for tc).
	if [ -e /sbin/tc ] || [ -e /usr/sbin/tc ]; then
		say "  SKIP  the filter in the hotplug script: a real tc is installed"
	else
		printf '#!/bin/sh\n[ "$1" = -batch ] && cat >> /tmp/tc.log || echo "$*" >> /tmp/tc.log\n[ ! -e /tmp/tc-fails ]\n' > /usr/sbin/tc
		printf '#!/bin/sh\ncat >> /tmp/nft.log\n' > /tmp/nft; chmod 755 /usr/sbin/tc /tmp/nft
		mkdir -p /tmp/segap; rm -f /tmp/segap/ports.json /tmp/tc.log
		[ ! -f /etc/segap/config.json ] || mv /etc/segap/config.json /tmp/config.kept
		hp add segap-2g-v1; hp add wlan0-v1
		check "no port map and no settings: a SegAP port gets the filter, another one doesn't" sh -c \
			"grep -qx 'filter add dev segap-2g-v1 egress protocol 802_3 pref 1 handle 0x5e6a matchall action drop' /tmp/tc.log && ! grep -q wlan0 /tmp/tc.log"
		mkdir -p /etc/segap
		printf '{"groups":[{"id":"g1","enabled":false,"devicesSeeEachOther":false},{"id":"g2","enabled":true,"devicesSeeEachOther":true},{"id":"g3","enabled":true,"devicesSeeEachOther":false}]}' > /etc/segap/config.json
		rm -f /tmp/tc.log
		hp add segap-2g-v2; hp add segap-5g-v3
		check "no port map yet (boot): by the settings, only where devices must not see each other" sh -c \
			"! grep -q segap-2g-v2 /tmp/tc.log && grep -q 'filter add dev segap-5g-v3 ' /tmp/tc.log"
		rm -f /etc/segap/config.json
		[ ! -f /tmp/config.kept ] || mv /tmp/config.kept /etc/segap/config.json
		printf '%s' '[{"name":"segap-2g-v1","bridge":"br-sg-g1","hairpin":false,"isolated":false,"dropLocal":false},{"name":"segap-2g-v2","bridge":"br-sg-g2","hairpin":false,"isolated":true,"dropLocal":true}]' > /tmp/segap/ports.json
		rm -f /tmp/tc.log
		hp add segap-2g-v1; hp add segap-2g-v2
		check "with a port map: only where devices must not see each other, clsact first" sh -c \
			"! grep -q segap-2g-v1 /tmp/tc.log && [ \"\$(grep -v show /tmp/tc.log | head -n 1)\" = 'qdisc replace dev segap-2g-v2 clsact' ] && grep -q 'filter add dev segap-2g-v2 ' /tmp/tc.log"
		touch /tmp/tc-fails
		env -i PATH=/tmp:/usr/sbin:/usr/bin:/sbin:/bin ACTION=add DEVICENAME=segap-2g-v2 sh -c '. /etc/hotplug.d/net/30-segap'
		check "tc without its kernel modules: nftables" grep -qx 'add rule netdev segap segap-2g-v2 meta protocol 0x0001 drop' /tmp/nft.log
		rm -rf /usr/sbin/tc /tmp/nft /tmp/tc-fails /tmp/tc.log /tmp/nft.log /tmp/segap
	fi

	say "== USB hotplug script and udhcpc's script"
	rm -f "$STUB_LOG"
	hpu() { env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin ACTION="$1" DEVTYPE=usb_device sh -c '. /etc/hotplug.d/usb/32-segap'; sleep 1; }
	hpu add; hpu remove; hpu change
	calls=$(grep -c '^usb-hotplug' "$STUB_LOG" 2>/dev/null)
	if [ "$calls" = 2 ]; then
		pass "segapd usb-hotplug runs for USB add and remove while segapd runs (2 of 3 events)"
	else
		fail "usb hotplug calls" "$(cat "$STUB_LOG" 2>/dev/null)"
	fi
	kill "$SOCK_PID" 2>/dev/null; rm -f /var/run/segapd.sock
	rm -f "$STUB_LOG"
	hpu add
	check "no segapd usb-hotplug while segapd isn't running" sh -c "! grep -q '^usb-hotplug' $STUB_LOG 2>/dev/null"
	env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin interface=eth1 ip=192.168.172.100 mask=24 router=192.168.172.1 \
		/usr/libexec/segap/udhcpc.sh bound
	check "udhcpc.sh hands the event and udhcpc's environment to segapd" \
		grep -q '^usb-dhcp-event bound interface=eth1 ip=192.168.172.100 mask=24 router=192.168.172.1' "$STUB_LOG"
fi

say "== rpcd plugin (ubus object segap)"
pgrep -x ubusd >/dev/null || { /sbin/ubusd -s /var/run/ubus/ubus.sock >/dev/null 2>&1 & sleep 1; }
/sbin/rpcd -s /var/run/ubus/ubus.sock -t 30 >/dev/null 2>&1 &
sleep 2
methods=$(ubus -v list segap 2>/dev/null | sed -n 's/^[[:space:]]*"\([a-z_]*\)":.*/\1/p' | sort | tr '\n' ' ')
if [ "$methods" = "apply board_fw board_get board_login board_password_reset board_reboot board_set config_get confirm logs mgmt_connect mgmt_disconnect mgmt_enroll mgmt_remove mgmt_status rollback start status stop ts_auth_key ts_exit_nodes ts_gc ts_info ts_install ts_login ts_logout ts_restart upgrade_release upgrade_releases upgrade_status usb_direction usb_enable_networking usb_link_delete usb_link_save usb_move_subnet usb_status validate watch " ]; then
	pass "ubus object segap has $methods"
else
	fail "ubus methods" "$(ubus -v list segap 2>&1)"
fi
call() { ubus -t 30 call segap "$@" 2>&1; }
check "status returns segapd's JSON" sh -c "ubus call segap status | jsonfilter -e '@.running' | grep -qx true"
check "config_get runs ctl config-get" sh -c "ubus call segap config_get | jsonfilter -e '@.config.ssid' | grep -qx SegAP-Test"
check "validate passes {config} on stdin" sh -c "ubus call segap validate '{\"config\":{\"ssid\":\"x\"}}' | jsonfilter -e '@.ok' | grep -qx true && grep -q '^validate .*\"ssid\": \"x\"' $STUB_LOG"
check "apply passes {config, rollbackS}" sh -c "ubus call segap apply '{\"config\":{\"ssid\":\"y\",\"groups\":[]},\"rollbackS\":60}' | jsonfilter -e '@.token' | grep -qx stub-token-1 && grep -q '^apply .*\"rollbackS\": 60' $STUB_LOG"
check "confirm passes {token}" sh -c "ubus call segap confirm '{\"token\":\"stub-token-1\"}' | jsonfilter -e '@.ok' | grep -qx true"
check "logs passes {lines}" sh -c "ubus call segap logs '{\"lines\":500}' | grep -q 'asked for 500 lines'"
for m in rollback start stop; do
	check "$m returns {ok}" sh -c "ubus call segap $m | jsonfilter -e '@.ok' | grep -qx true"
done
check "usb_status returns segapd's JSON" sh -c "ubus call segap usb_status | jsonfilter -e '@.links[0].id' | grep -qx u1"
check "usb_link_save passes {link, reachFrom}" sh -c "ubus call segap usb_link_save '{\"link\":{\"id\":\"u3\",\"serial\":\"2A84859D0F3A\"},\"reachFrom\":[\"g1\"]}' | jsonfilter -e '@.id' | grep -qx u3 && grep '^usb_link_save' $STUB_LOG | tail -n 1 | grep -q '\"reachFrom\": \[ \"g1\" \]'"
check "board_set passes {id, changes}" sh -c "ubus call segap board_set '{\"id\":\"u1\",\"changes\":{\"sys\":{\"hostname\":\"f1\"}}}' | jsonfilter -e '@.reboot' | grep -qx true && grep '^board_set' $STUB_LOG | tail -n 1 | grep -q hostname"
check "board_login passes a boolean test" sh -c "ubus call segap board_login '{\"id\":\"u1\",\"user\":\"admin\",\"pass\":\"x\",\"test\":true}' | jsonfilter -e '@.ok' | grep -qx true && grep '^board_login' $STUB_LOG | tail -n 1 | grep -q '\"test\": true'"
check "watch passes {on, seconds}" sh -c "ubus call segap watch '{\"on\":true,\"seconds\":30}' | jsonfilter -e '@.watching' | grep -qx true"
check "ts_info returns segapd's JSON" sh -c "ubus call segap ts_info | jsonfilter -e '@.pinned' | grep -qx 1.106.6"
check "ts_auth_key passes {id, key}" sh -c "ubus call segap ts_auth_key '{\"id\":\"g1\",\"key\":\"tskey-auth-k123456789\"}' | jsonfilter -e '@.ok' | grep -qx true && grep '^ts_auth_key' $STUB_LOG | tail -n 1 | grep -q '\"key\": \"tskey-auth-k123456789\"'"
check "ts_exit_nodes passes {id}" sh -c "ubus call segap ts_exit_nodes '{\"id\":\"g1\"}' | jsonfilter -e '@.nodes[0].name' | grep -qx home-server"
check "mgmt_enroll passes {serverUrl, code}" sh -c "ubus call segap mgmt_enroll '{\"serverUrl\":\"segap-mgmt.tail1234.ts.net\",\"code\":\"K7Q2-M9XD-4H\"}' | jsonfilter -e '@.deviceId' | grep -qx dev-0001 && grep '^mgmt_enroll' $STUB_LOG | tail -n 1 | grep -q '\"code\": \"K7Q2-M9XD-4H\"'"
check "mgmt_enroll passes {link}" sh -c "ubus call segap mgmt_enroll '{\"link\":\"segap://mgmt/enroll?u=x&c=K7Q2\"}' | jsonfilter -e '@.ok' | grep -qx true && grep '^mgmt_enroll' $STUB_LOG | tail -n 1 | grep -q '\"link\"'"
check "mgmt_enroll passes {publicUrl} (P5b)" sh -c "ubus call segap mgmt_enroll '{\"serverUrl\":\"segap-mgmt.tail1234.ts.net\",\"code\":\"K7Q2-M9XD-4H\",\"publicUrl\":\"https://segap-mgmt.tail1234.ts.net:8443/api/v1/agent/enroll\"}' | jsonfilter -e '@.routerNode' | grep -qx true && grep '^mgmt_enroll' $STUB_LOG | tail -n 1 | grep -q '\"publicUrl\": \"https://segap-mgmt.tail1234.ts.net:8443/api/v1/agent/enroll\"' && ubus call segap mgmt_status | jsonfilter -e '@.routerNode.ip' | grep -qx 100.70.1.2"
check "mgmt_status, mgmt_disconnect, mgmt_connect, mgmt_remove" sh -c "ubus call segap mgmt_status | jsonfilter -e '@.phase' | grep -qx connected && ubus call segap mgmt_disconnect | jsonfilter -e '@.ok' | grep -qx true && ubus call segap mgmt_status | jsonfilter -e '@.enabled' | grep -qx false && ubus call segap mgmt_connect >/dev/null && ubus call segap mgmt_remove >/dev/null && ubus call segap mgmt_status | jsonfilter -e '@.enrolled' | grep -qx false"
check "undeclared arguments are refused" sh -c "! ubus call segap status '{\"x\":1}' 2>/dev/null"
check "segapd gets only the declared arguments (LuCI's ubus_rpc_session is dropped)" sh -c "ubus call segap confirm '{\"token\":\"stub-token-1\",\"ubus_rpc_session\":\"x\"}' >/dev/null && grep '^confirm' $STUB_LOG | tail -n 1 | grep -qx 'confirm { \"token\": \"stub-token-1\" }'"
touch /tmp/segapd-stub/fail-status
check "segapd's {error} (exit 1) comes back as {error}" sh -c "ubus call segap status | jsonfilter -e '@.error' | grep -q 'stub: status failed'"
rm -f /tmp/segapd-stub/fail-status
touch /tmp/segapd-stub/garbage-logs
check "non-JSON output becomes {error}" sh -c "ubus call segap logs | jsonfilter -e '@.error' | grep -q 'failed (exit 2)'"
rm -f /tmp/segapd-stub/garbage-logs
touch /tmp/segapd-stub/hang-status
check "a hung segapd is cut off after 10 s with {error}" sh -c "ubus -t 30 call segap status | jsonfilter -e '@.error' | grep -q 'did not answer within 10 s'"
rm -f /tmp/segapd-stub/hang-status
check "no request file is left behind (it may hold passwords)" sh -c '[ -z "$(ls -A /var/run/segap-rpc 2>/dev/null)" ] && [ "$(ls -ld /var/run/segap-rpc | cut -c1-10)" = drwx------ ]'

REAL=/segapd-dist/segapd-x86_64-upx
[ -x "$REAL" ] || REAL=/segapd-dist/segapd-x86_64
if [ -n "$SEGAP_IPK" ] && [ -x "$REAL" ] && [ "${KEEP_RUNNING:-}" != 1 ]; then
	say "== the local API: the real segapd ($(basename "$REAL")) serving the plugin and scripts on 127.0.0.1"
	# The stub steps aside; a wrapper logs every run of segapd, so the fast path is seen not to run it.
	mv /usr/sbin/segapd /usr/sbin/segapd.stub
	cp "$REAL" /usr/sbin/segapd.real
	printf '#!/bin/sh\necho "exec $*" >> /tmp/segapd-exec.log\nexec /usr/sbin/segapd.real "$@"\n' > /usr/sbin/segapd
	chmod 755 /usr/sbin/segapd /usr/sbin/segapd.real
	rm -f /tmp/segapd-exec.log /etc/segap/config.json /etc/segap/stopped
	start_daemon() {
		rm -f /var/run/segapd/token
		/usr/sbin/segapd.real run >/tmp/segapd-run.log 2>&1 &
		DPID=$!
		i=0
		while [ ! -s /var/run/segapd/token ] && [ $i -lt 15 ]; do sleep 1; i=$((i + 1)); done
	}
	start_daemon
	# BusyBox nc is the first choice: a wrapper logs its use (the real one comes back for the timings).
	NC_LINK=$(readlink /usr/bin/nc)
	rm -f /usr/bin/nc /tmp/nc.log
	printf '#!/bin/sh\necho "nc $*" >> /tmp/nc.log\nexec /bin/busybox nc "$@"\n' > /usr/bin/nc
	chmod 755 /usr/bin/nc
	tok=$(cat /var/run/segapd/token 2>/dev/null)
	if [ -n "$tok" ]; then pass "segapd wrote its token"; else fail "no token" "$(cat /tmp/segapd-run.log)"; fi
	check "token 0600 in a 0700 directory, port 7380" sh -c '[ "$(ls -l /var/run/segapd/token | cut -c1-10)" = -rw------- ] && [ "$(ls -ld /var/run/segapd | cut -c1-10)" = drwx------ ] && [ "$(cat /var/run/segapd/port)" = 7380 ]'
	# Listening on 127.0.0.1:7380 (0x1CD4) and nowhere else.
	check "listens on 127.0.0.1:7380 only" sh -c 'grep -q "0100007F:1CD4 00000000:0000 0A" /proc/net/tcp && ! grep ":1CD4 00000000:0000 0A" /proc/net/tcp | grep -qv "0100007F:1CD4" && ! grep -q ":1CD4 " /proc/net/tcp6 2>/dev/null'
	check "ubus status through the local API (segapd not run)" sh -c "ubus call segap status | jsonfilter -e '@.running' | grep -qx true && ! grep -q '^exec ctl' /tmp/segapd-exec.log 2>/dev/null"
	check "config_get through the local API" sh -c "ubus call segap config_get | jsonfilter -e '@.config.ssid' | grep -qx SegAP && ! grep -q '^exec ctl' /tmp/segapd-exec.log 2>/dev/null"
	check "usb_status through the local API" sh -c "ubus call segap usb_status | jsonfilter -e '@.boards' >/dev/null && ! grep -q '^exec ctl' /tmp/segapd-exec.log 2>/dev/null"
	check "ts_info through the local API (the real segapd: the pinned Tailscale, the memory)" sh -c "ubus call segap ts_info | jsonfilter -e '@.pinned' | grep -qx 1.106.6 && ubus call segap ts_info | jsonfilter -e '@.nodeMB' | grep -qx 36 && ! grep -q '^exec ctl' /tmp/segapd-exec.log 2>/dev/null"
	check "mgmt_status through the local API (the real segapd: not enrolled)" sh -c "ubus call segap mgmt_status | jsonfilter -e '@.phase' | grep -qx off && ! grep -q '^exec ctl' /tmp/segapd-exec.log 2>/dev/null"
	check "mgmt_enroll: the real agent's HTTP client reports an unreachable server" sh -c "ubus call segap mgmt_enroll '{\"serverUrl\":\"http://127.0.0.1:1\",\"code\":\"K7Q2-M9XD-4H\"}' | jsonfilter -e '@.error' | grep -q \"Can't reach 127.0.0.1\" && [ ! -e /etc/segap/mgmt.json ]"
	check "segapd's errors come back as {error}, not run again" sh -c "ubus call segap board_get '{\"id\":\"u9\",\"what\":\"status\"}' | jsonfilter -e '@.error' | grep -q 'no USB link' && ! grep -q '^exec ctl' /tmp/segapd-exec.log 2>/dev/null"
	check "logs passes {lines} through the local API" sh -c "ubus call segap logs '{\"lines\":50}' | jsonfilter -e '@.lines[*]' | grep -q 'local API on http://127.0.0.1:7380' && ! grep -q '^exec ctl' /tmp/segapd-exec.log 2>/dev/null"
	check "the plugin's calls went through BusyBox nc" sh -c 'grep -q "^nc 127.0.0.1 7380" /tmp/nc.log && [ "$(grep -c "^nc 127.0.0.1 7380" /tmp/nc.log)" -ge 5 ]'
	check "no request file is left behind" sh -c '[ -z "$(ls -A /var/run/segap-rpc 2>/dev/null)" ] && [ -z "$(ls /var/run/segapd | grep -v "^port$\|^token$")" ]'
	# A raw HTTP/1.0 request through nc, as the plugin sends it: the daemon answers and closes, nc exits.
	nc_req() { # nc_req <method> <body>
		printf 'POST /ctl/%s HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: %s\r\n\r\n%s' "$1" "${#2}" "$2" |
			/bin/busybox nc 127.0.0.1 7380
	}
	out=$(nc_req status "{\"token\":\"$tok\",\"params\":null}")
	if printf '%s' "$out" | head -n 1 | grep -q '^HTTP/1.1 200 OK' && printf '%s' "$out" | tr -d '\r' | sed '1,/^$/d' | jsonfilter -e '@.result.running' | grep -qx true; then
		pass "nc: the right token gets 200 and the result, then the daemon closes (nc exits)"
	else
		fail "nc request" "$out"
	fi
	out=$(nc_req status '{"token":"0123456789abcdef0123456789abcdef","params":null}')
	if printf '%s' "$out" | head -n 1 | grep -q '^HTTP/1.1 403'; then pass "nc: a wrong token gets 403"; else fail "nc wrong token" "$out"; fi
	# Without the token, with a wrong one, or not POST /ctl/<method>: refused (403, 404), nothing runs.
	echo '{"params":{}}' > /tmp/req-notoken.json
	echo '{"token":"0123456789abcdef0123456789abcdef","params":{}}' > /tmp/req-wrong.json
	printf '{"token":"%s","params":{}}' "$tok" > /tmp/req-right.json
	uclient-fetch -O /tmp/out.json --post-file=/tmp/req-notoken.json http://127.0.0.1:7380/ctl/status >/tmp/f.err 2>&1; rcn=$?
	uclient-fetch -O /tmp/out.json --post-file=/tmp/req-wrong.json http://127.0.0.1:7380/ctl/status >>/tmp/f.err 2>&1; rcw=$?
	uclient-fetch -O /tmp/out.json --post-file=/tmp/req-right.json http://127.0.0.1:7380/status >>/tmp/f.err 2>&1; rcp=$?
	if [ $rcn = 8 ] && [ $rcw = 8 ] && [ $rcp = 8 ] && [ "$(grep -c 'HTTP error 403' /tmp/f.err)" = 2 ] && grep -q 'HTTP error 404' /tmp/f.err; then
		pass "no token / a wrong token: 403; another path: 404 (uclient-fetch exit 8)"
	else
		fail "token check" "no token $rcn, wrong $rcw, path $rcp: $(cat /tmp/f.err)"
	fi
	check "the right token: 200 and the result" sh -c "uclient-fetch -q -O - --post-file=/tmp/req-right.json http://127.0.0.1:7380/ctl/status | jsonfilter -e '@.result.running' | grep -qx true"
	# The scripts: through the local API too.
	rm -f /tmp/segapd-exec.log
	env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin interface=eth9 ip=192.168.172.100 mask=24 router=192.168.172.1 /usr/libexec/segap/udhcpc.sh bound
	env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin ACTION=add sh -c '. /etc/hotplug.d/usb/32-segap'
	env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin ACTION=add DEVICENAME=segap-2g-v1 sh -c '. /etc/hotplug.d/net/30-segap'
	sleep 1
	check "udhcpc.sh and both hotplug scripts use the local API (segapd not run)" sh -c '[ ! -s /tmp/segapd-exec.log ]'
	check "fastcall.sh: exit 0 and the result from the daemon" sh -c "[ \"\$(/usr/libexec/segap/fastcall.sh port_hotplug '{\"action\":\"add\",\"device\":\"segap-2g-v1\"}')\" = '{\"result\":{\"ok\":true}}' ]"
	check "fastcall.sh: exit 2 on segapd's error (no fallback then)" sh -c "/usr/libexec/segap/fastcall.sh board_get '{\"id\":\"u9\",\"what\":\"status\"}' 2>/dev/null; [ \$? = 2 ] && [ ! -s /tmp/segapd-exec.log ]"
	# Timings (ms per call; x86-64 here: on a MIPS router running segapd costs about 0.7 s more).
	printf '%s\n' 'let n = +ARGV[0], cmd = ARGV[1];' 'let a = clock(true);' 'for (let i = 0; i < n; i++) system(cmd);' \
		'let b = clock(true);' 'printf("%.1f", ((b[0] - a[0]) * 1e9 + (b[1] - a[1])) / n / 1e6);' > /tmp/time.uc
	rm -f /usr/bin/nc
	ln -s "$NC_LINK" /usr/bin/nc
	t_fast=$(ucode /tmp/time.uc 20 "ubus call segap status >/dev/null")
	t_fastlogs=$(ucode /tmp/time.uc 20 "ubus call segap logs '{\"lines\":5}' >/dev/null")
	t_fastcall=$(ucode /tmp/time.uc 20 "/usr/libexec/segap/fastcall.sh status >/dev/null")
	t_ctl=$(ucode /tmp/time.uc 20 "/usr/sbin/segapd.real ctl status >/dev/null")
	# Without nc: uclient-fetch, the second choice; still no run of segapd.
	mv /usr/bin/nc /usr/bin/nc.aside
	rm -f /tmp/segapd-exec.log
	check "no nc: the plugin uses uclient-fetch (segapd not run)" sh -c "ubus call segap status | jsonfilter -e '@.running' | grep -qx true && [ ! -s /tmp/segapd-exec.log ]"
	check "no nc: fastcall.sh uses uclient-fetch" sh -c "[ \"\$(/usr/libexec/segap/fastcall.sh port_hotplug '{\"action\":\"add\",\"device\":\"x-v1\"}')\" = '{\"result\":{\"ok\":true}}' ]"
	t_fetch=$(ucode /tmp/time.uc 20 "ubus call segap status >/dev/null")
	mv /usr/bin/nc.aside /usr/bin/nc
	# The daemon stops (SIGTERM): its token goes, and the plugin runs segapd instead.
	kill "$DPID"; wait "$DPID" 2>/dev/null
	check "the token is removed when segapd exits" sh -c '[ ! -e /var/run/segapd/token ]'
	rm -f /tmp/segapd-exec.log
	check "no daemon: the plugin runs segapd ctl (fallback)" sh -c "ubus call segap status | jsonfilter -e '@.running' | grep -qx false && grep -q '^exec ctl status' /tmp/segapd-exec.log"
	t_slow=$(ucode /tmp/time.uc 10 "ubus call segap status >/dev/null")
	# A crashed daemon (SIGKILL) leaves its token: nothing listens, so the plugin still falls back.
	start_daemon
	kill -9 "$DPID"; wait "$DPID" 2>/dev/null
	rm -f /tmp/segapd-exec.log
	check "a stale token after a crash: fallback to segapd ctl" sh -c "[ -s /var/run/segapd/token ] && ubus call segap status | jsonfilter -e '@.running' | grep -qx false && grep -q '^exec ctl status' /tmp/segapd-exec.log"
	check "the scripts fall back to running segapd without a daemon" sh -c "env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin interface=eth9 /usr/libexec/segap/udhcpc.sh deconfig; grep -q '^exec usb-dhcp-event deconfig' /tmp/segapd-exec.log"
	say "  timings (ms per call, x86-64 container): ubus call status via nc $t_fast (logs $t_fastlogs), via uclient-fetch $t_fetch; fastcall.sh (nc) $t_fastcall; segapd ctl (UPX) $t_ctl; ubus call status via segapd ctl (no daemon) $t_slow"
	# Back to the stub for the rest; nothing of the real daemon's is left.
	rm -rf /var/run/segapd /tmp/segap /etc/segap/config.json /etc/segap/stopped /etc/segap/state
	mv /usr/sbin/segapd.stub /usr/sbin/segapd
	rm -f /usr/sbin/segapd.real
fi

if [ -n "$SEGAP_IPK" ] && [ -x "$REAL" ] && [ "${KEEP_RUNNING:-}" != 1 ]; then
	say "== segapd upgrade: the detached runner with the real opkg (remove, install, the old package put back)"
	# This container takes mipsel packages for the test; the new package's segapd is a script that says its version.
	cp /etc/opkg.conf /tmp/opkg.conf.orig
	printf 'arch all 1\narch noarch 1\narch x86_64 10\narch mipsel_24kc 20\n' >> /etc/opkg.conf
	repack() { # repack <version> <extra Depends> <out>
		U=/tmp/repack && rm -rf $U && mkdir -p $U/o $U/d $U/c
		tar -xzf "$SEGAP_IPK" -C $U/o && tar -xzf $U/o/data.tar.gz -C $U/d && tar -xzf $U/o/control.tar.gz -C $U/c
		printf '#!/bin/sh\n[ "$1" = version ] && echo %s\n' "$1" > $U/d/usr/sbin/segapd
		sed -i -e "s/^Version: .*/Version: $1/" -e "s/^Depends: /Depends: $2/" $U/c/control
		(cd $U/d && tar -czf ../o/data.tar.gz .) && (cd $U/c && tar -czf ../o/control.tar.gz .) &&
			(cd $U/o && tar -czf "$3" ./debian-binary ./data.tar.gz ./control.tar.gz)
		rm -rf $U
	}
	same() { [ "$(md5sum < "$1")" = "$(md5sum < "$2")" ]; }
	repack 9.9.9-1 "" /tmp/segap_9.9.9-1_mipsel_24kc.ipk
	repack 9.9.9-2 "segap-no-such-package, " /tmp/segap_9.9.9-2_mipsel_24kc.ipk
	mkdir -p /etc/segap && echo '{"ssid":"upgrade-kept"}' > /etc/segap/config.json && echo '{"serverUrl":"https://x","token":"t"}' > /etc/segap/mgmt.json
	cp /etc/segap/config.json /tmp/config.before && cp /etc/segap/mgmt.json /tmp/mgmt.before
	OLDV=$(sed -n 's/^Version: //p' /usr/lib/opkg/info/segap.control)
	out=$("$REAL" upgrade /tmp/segap_9.9.9-1_mipsel_24kc.ipk 2>&1); rc=$?
	res=$(cat /tmp/segap-upgrade/result.json 2>/dev/null)
	if [ $rc = 0 ] && [ "$(printf '%s' "$res" | jsonfilter -e '@.installed')" = 9.9.9-1 ] && [ "$(/usr/sbin/segapd version)" = 9.9.9-1 ] &&
		opkg list-installed segap | grep -q '9.9.9-1' && same /tmp/config.before /etc/segap/config.json && same /tmp/mgmt.before /etc/segap/mgmt.json; then
		pass "segapd upgrade $OLDV -> 9.9.9-1: removed, installed, /etc/segap as before ($res)"
	else
		fail "segapd upgrade" "$out"
	fi
	check "the old package kept as an .ipk in /tmp (installable)" sh -c "tar -xzOf /tmp/segap-upgrade/segap_${OLDV}_previous.ipk ./control.tar.gz | tar -xzOf - ./control | grep -qx 'Version: $OLDV'"
	out=$("$REAL" upgrade /tmp/segap_9.9.9-2_mipsel_24kc.ipk 2>&1); rc=$?
	res=$(cat /tmp/segap-upgrade/result.json 2>/dev/null)
	if [ $rc = 1 ] && [ "$(printf '%s' "$res" | jsonfilter -e '@.rolledBack')" = true ] && [ "$(/usr/sbin/segapd version)" = 9.9.9-1 ] &&
		opkg list-installed segap | grep -q '9.9.9-1' && same /tmp/config.before /etc/segap/config.json; then
		pass "a package that doesn't install: the previous one (rebuilt from its files) is put back by opkg ($(printf '%s' "$res" | jsonfilter -e '@.message'))"
	else
		fail "upgrade rollback" "$out"
	fi
	check "refused without room: the numbers" sh -c "printf '#!/bin/sh\necho \"Filesystem 1024-blocks Used Available Capacity Mounted on\"\necho \"overlayfs:/overlay 100 99 1 99%% /\"\n' > /tmp/df; chmod 755 /tmp/df; mkdir -p /tmp/fakedf && cp /tmp/df /tmp/fakedf/df; PATH=/tmp/fakedf:\$PATH $REAL ctl upgrade '{\"ipk\":\"$SEGAP_IPK\"}' | jsonfilter -e '@.error' | grep -q 'not enough flash: 1 KB free'"
	# Back to the stub for the rest.
	cp /tmp/opkg.conf.orig /etc/opkg.conf
	sed 's/\r$//' "$T/stub/segapd" > /usr/sbin/segapd
	chmod 755 /usr/sbin/segapd
	rm -rf /tmp/segap-upgrade /tmp/fakedf /etc/segap/config.json /etc/segap/mgmt.json
fi

say "== ACL (rpcd logins with only luci-app-segap)"
HASH=$(uhttpd -m segap-test)
cat >> /etc/config/rpcd <<EOF

config login
	option username 'segapro'
	option password '$HASH'
	list read 'luci-app-segap'

config login
	option username 'segaprw'
	option password '$HASH'
	list read 'luci-app-segap'
	list write 'luci-app-segap'
EOF
killall -HUP rpcd; sleep 2
access() {
	sid=$(ubus call session login "{\"username\":\"$1\",\"password\":\"segap-test\"}" | jsonfilter -e '@.ubus_rpc_session')
	ubus call session access "{\"ubus_rpc_session\":\"$sid\",\"scope\":\"ubus\",\"object\":\"segap\",\"function\":\"$2\"}" | jsonfilter -e '@.access'
}
ro_ok=1; rw_ok=1
READ_METHODS="status config_get logs usb_status board_get watch ts_info ts_exit_nodes mgmt_status"
WRITE_METHODS="validate apply confirm rollback start stop usb_link_save usb_link_delete usb_direction usb_enable_networking usb_move_subnet board_set board_reboot board_fw board_login board_password_reset ts_install ts_login ts_logout ts_auth_key ts_restart ts_gc mgmt_enroll mgmt_connect mgmt_disconnect mgmt_remove"
for m in $READ_METHODS; do
	[ "$(access segapro $m)" = true ] || ro_ok=0
	[ "$(access segaprw $m)" = true ] || rw_ok=0
done
for m in $WRITE_METHODS; do
	[ "$(access segapro $m)" = false ] || ro_ok=0
	[ "$(access segaprw $m)" = true ] || rw_ok=0
done
[ $ro_ok = 1 ] && pass "read ACL: $READ_METHODS only" || fail "read ACL is not $READ_METHODS only"
[ $rw_ok = 1 ] && pass "write ACL: $WRITE_METHODS" || fail "write ACL does not grant the write methods"

if [ "${KEEP_RUNNING:-}" = 1 ]; then
	say "== LuCI left running for the browser check"
	sed -i "s|^root:[^:]*:|root:$HASH:|" /etc/shadow
	# procd's "system" object (LuCI's header reads system board): procd doesn't run here.
	cp "$T/stub/system.uc" /usr/share/rpcd/ucode/test-system.uc
	killall -HUP rpcd; sleep 2
	/usr/sbin/uhttpd -f -h /www -r OpenWrt -x /cgi-bin -u /ubus -t 60 -T 30 -A 1 -n 3 -N 100 -R -p 0.0.0.0:80 >/tmp/uhttpd.log 2>&1 &
	sleep 1
	touch /tmp/segap-ready
else
	say "== remove"
	rm -f "$STUB_LOG"
	if opkg remove $ARCHS luci-app-segap >/tmp/opkg-remove.log 2>&1; then pass "opkg remove luci-app-segap"; else fail "opkg remove luci-app-segap" "$(cat /tmp/opkg-remove.log)"; fi
	sleep 2
	check "rpcd dropped the segap object (postrm HUP)" sh -c '! ubus list segap >/dev/null 2>&1'
	if [ -n "$SEGAP_IPK" ]; then
		echo '{"ssid":"kept"}' > /etc/segap/config.json
		if opkg remove $ARCHS segap >/tmp/opkg-remove.log 2>&1; then pass "opkg remove segap"; else fail "opkg remove segap" "$(cat /tmp/opkg-remove.log)"; fi
		check "prerm stopped SegAP (segapd stop: removes everything)" grep -q '^stop' "$STUB_LOG"
		check "prerm disabled the service" sh -c '[ ! -e /etc/rc.d/S99segap ] && [ ! -e /etc/rc.d/K10segap ]'
		check "package files are gone" sh -c '[ ! -e /usr/sbin/segapd ] && [ ! -e /etc/init.d/segap ] && [ ! -e /etc/hotplug.d/net/30-segap ] && [ ! -e /etc/hotplug.d/usb/32-segap ] && [ ! -e /usr/libexec/segap/udhcpc.sh ] && [ ! -e /usr/libexec/segap/fastcall.sh ]'
		check "the settings stay (/etc/segap/config.json)" grep -q kept /etc/segap/config.json
	fi
	LAUNCHER_IPK=$(ls /dist/segap-launcher_*_all.ipk 2>/dev/null | head -n 1)
	if [ -n "$LAUNCHER_IPK" ]; then
		say "== segap-launcher (the full edition from SegAP storage: routers with little flash)"
		rm -f /etc/segap/config.json
		install_pkg "$LAUNCHER_IPK" $ARCHS
		ctl=/usr/lib/opkg/info/segap-launcher.control
		check "control: Provides segap, Conflicts segap and segap-lite, Architecture all" sh -c "grep -qx 'Provides: segap' $ctl && grep -qx 'Conflicts: segap, segap-lite' $ctl && grep -qx 'Architecture: all' $ctl"
		size=$(sed -n 's/^Installed-Size: //p' "$ctl")
		files=$(opkg files segap-launcher | grep '^/' | while read -r f; do [ -f "$f" ] && wc -c < "$f"; done | awk '{s+=$1} END {print s}')
		if [ -n "$files" ] && [ "$files" -lt 16384 ]; then pass "small: $files bytes in files (opkg Installed-Size $size, with tar headers)"; else fail "$files bytes in files, Installed-Size $size"; fi
		expect_mode /usr/sbin/segapd 755
		expect_mode /etc/init.d/segap 755
		expect_mode /usr/libexec/segap/fastcall.sh 755
		expect_mode /usr/libexec/segap/udhcpc.sh 755
		expect_mode /etc/hotplug.d/net/30-segap 644
		expect_mode /etc/segap 700
		check "sh -n the launcher and its maintainer scripts" sh -c 'sh -n /usr/sbin/segapd && sh -n /usr/lib/opkg/info/segap-launcher.postinst && sh -n /usr/lib/opkg/info/segap-launcher.prerm'
		check "no CR in the launcher" sh -c '! grep -q "$(printf "\r")" /usr/sbin/segapd'
		check "postinst enabled the service (S99/K10 links)" sh -c '[ -L /etc/rc.d/S99segap ] && [ -L /etc/rc.d/K10segap ]'
		# No storage (nothing under /mnt in this container): the launcher says where the binary should be.
		out=$(/usr/sbin/segapd version 2>&1); rc=$?
		if [ $rc = 1 ] && printf '%s' "$out" | grep -q 'segapd: the full edition is on external storage: <storage>/segap/bin/segapd not found (no SD card or USB drive'; then
			pass "no storage: $out"
		else
			fail "no storage (exit $rc)" "$out"
		fi
		check "no storage: ctl answers {error} as JSON (LuCI shows it)" sh -c "/usr/sbin/segapd ctl status | jsonfilter -e '@.error' | grep -q 'the full edition is on external storage'"
		# A USB drive at /mnt/usb holding segap/ (the mount table as a file; a disk filesystem).
		mkdir -p /mnt/usb/segap/bin /mnt/flash/segap/bin /tmp/lt
		printf '#!/bin/sh\necho "full segapd: $*"\n' > /mnt/usb/segap/bin/segapd
		cp /mnt/usb/segap/bin/segapd /mnt/flash/segap/bin/segapd
		chmod 755 /mnt/usb/segap/bin/segapd /mnt/flash/segap/bin/segapd
		printf '/dev/root /rom squashfs ro 0 0\noverlayfs:/overlay / overlay rw 0 0\ntmpfs /tmp tmpfs rw 0 0\n/dev/sda1 /mnt/usb ext4 rw,relatime 0 0\n' > /tmp/lt/mounts
		check "the launcher runs <storage>/segap/bin/segapd with the arguments" sh -c "[ \"\$(SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd ctl status '{}')\" = 'full segapd: ctl status {}' ]"
		check "run (at boot) execs it at once when the drive is there" sh -c "[ \"\$(SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd run --http-port 7380)\" = 'full segapd: run --http-port 7380' ]"
		check "a folder on the router's flash under /mnt is not storage" sh -c "printf 'overlayfs:/overlay / overlay rw 0 0\n' > /tmp/lt/flash; SEGAP_MOUNTS=/tmp/lt/flash /usr/sbin/segapd version 2>&1 | grep -q 'not found'"
		chmod 644 /mnt/usb/segap/bin/segapd
		check "a binary that can't be run (noexec, no x bit) is named" sh -c "SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd version 2>&1 | grep -q '/mnt/usb/segap/bin/segapd can.t be run'"
		chmod 755 /mnt/usb/segap/bin/segapd
		mkdir -p /srv/sd/segap/bin && cp /mnt/usb/segap/bin/segapd /srv/sd/segap/bin/segapd && sed -i 's/full/configured/' /srv/sd/segap/bin/segapd
		echo '{"tailscaleStorage":"/srv/sd/"}' > /etc/segap/config.json
		check "the config's tailscaleStorage is used first" sh -c "[ \"\$(SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd version)\" = 'configured segapd: version' ]"
		rm -f /etc/segap/config.json
		if [ -n "$SEGAP_IPK" ]; then
			# Without --force-depends (it turns opkg's Conflicts check into a notice); the dependencies are there from
			# segap's own install above.
			opkg install $ARCHS "$SEGAP_IPK" >/tmp/opkg-conflict.log 2>&1
			if [ ! -e /usr/lib/opkg/info/segap.control ] && grep -qi 'conflict' /tmp/opkg-conflict.log; then
				pass "segap can't be installed with segap-launcher (Conflicts)"
			else
				fail "segap installed next to segap-launcher" "$(cat /tmp/opkg-conflict.log)"
			fi
		fi
		if opkg install $ARCHS "$LUCI_IPK" >/tmp/opkg-luci.log 2>&1 || opkg install --force-depends $ARCHS "$LUCI_IPK" >/tmp/opkg-luci.log 2>&1; then
			pass "luci-app-segap installs on segap-launcher (Provides: segap)"
			opkg remove $ARCHS luci-app-segap >/dev/null 2>&1
		else
			fail "luci-app-segap on segap-launcher" "$(cat /tmp/opkg-luci.log)"
		fi
		# LuCI for SegAP from the storage (flash too small for luci-app-segap): unpacked there and linked at start.
		VER=$(sed -n 's/^Version: //p' "$ctl")
		LPATHS="www/luci-static/resources/segap www/luci-static/resources/view/segap usr/share/luci/menu.d/luci-app-segap.json usr/share/rpcd/acl.d/luci-app-segap.json usr/share/rpcd/ucode/segap.uc"
		links_ok() {
			for p in $LPATHS; do
				[ "$(readlink "/$p")" = "/mnt/usb/segap/luci/root/$p" ] || { echo "/$p -> $(readlink "/$p")"; return 1; }
			done
		}
		mkdir -p /mnt/usb/segap/pkg /www/luci-static/resources/view/segap # an empty folder left by a removal
		cp "$LUCI_IPK" /mnt/usb/segap/pkg/
		out=$(SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd ctl luci_install 2>/dev/null)
		if printf '%s' "$out" | jsonfilter -e '@.ok' | grep -qx true && [ "$(printf '%s' "$out" | jsonfilter -e '@.links')" = 5 ] &&
			[ "$(cat /mnt/usb/segap/luci/version)" = "$VER" ] && [ -f /mnt/usb/segap/luci/root/www/luci-static/resources/view/segap/management.js ]; then
			pass "ctl luci_install: luci-app-segap $VER unpacked onto the storage, 5 links ($out)"
		else
			fail "ctl luci_install" "$out"
		fi
		check "the five links point into the storage (an empty leftover folder replaced)" links_ok
		check "LuCI's files through the links" sh -c '[ -f /www/luci-static/resources/view/segap/management.js ] && [ -f /www/luci-static/resources/segap/common.js ] && jsonfilter -i /usr/share/rpcd/acl.d/luci-app-segap.json -e "@[\"luci-app-segap\"]" >/dev/null'
		# rpcd runs itself again on each SIGHUP (luci-app-segap's install and removal above sent two, the links a third:
		# the launcher sends it again when one was lost); give it up to 30 s on a busy machine
		i=0
		while ! ubus -v list segap 2>/dev/null | grep -q mgmt_enroll && [ $i -lt 30 ]; do sleep 1; i=$((i + 1)); done
		check "rpcd sees the segap object (its plugin from the storage)" sh -c "ubus -v list segap | grep -q mgmt_enroll"
		check "a re-run changes nothing and reloads nothing" sh -c "[ -z \"\$(SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd luci-links 2>&1)\" ]"
		check "after the re-run the links are the same" links_ok
		ln -sfn /nowhere /usr/share/rpcd/ucode/segap.uc
		check "at start (run) a wrong link is repaired, then segapd runs" sh -c "SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd run 2>&1 | tr '\n' ' ' | grep -q '1 link(s) made, rpcd reloaded .*full segapd: run'"
		check "repaired" links_ok
		rm -f /usr/share/rpcd/acl.d/luci-app-segap.json
		touch /usr/lib/opkg/info/luci-app-segap.control
		check "luci-app-segap installed on flash: the launcher leaves LuCI alone" sh -c "SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd luci-links && [ ! -e /usr/share/rpcd/acl.d/luci-app-segap.json ]"
		rm -f /usr/lib/opkg/info/luci-app-segap.control
		check "no storage at start: the links are left dangling, and it says so" sh -c "SEGAP_MOUNTS=/tmp/lt/flash /usr/sbin/segapd luci-links 2>&1 | grep -q 'links to its LuCI pages are left as they are' && [ -L /usr/share/rpcd/ucode/segap.uc ]"
		echo 0.0.1-1 > /mnt/usb/segap/luci/version
		rm -f /usr/share/rpcd/acl.d/luci-app-segap.json
		check "another version on the storage is not linked (it says so)" sh -c "SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd luci-links 2>&1 | grep -q 'is 0.0.1-1, not $VER' && [ ! -e /usr/share/rpcd/acl.d/luci-app-segap.json ]"
		check "luci-install refuses another package" sh -c "! SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd luci-install /mnt/usb/segap/bin/segapd 2>/dev/null"
		echo "$VER" > /mnt/usb/segap/luci/version
		SEGAP_MOUNTS=/tmp/lt/mounts /usr/sbin/segapd luci-links >/dev/null 2>&1
		check "linked again" links_ok
		if opkg remove $ARCHS segap-launcher >/tmp/opkg-remove.log 2>&1; then pass "opkg remove segap-launcher"; else fail "opkg remove segap-launcher" "$(cat /tmp/opkg-remove.log)"; fi
		check "launcher files gone, service disabled" sh -c '[ ! -e /usr/sbin/segapd ] && [ ! -e /etc/init.d/segap ] && [ ! -e /etc/rc.d/S99segap ]'
		# rpcd reloads its plugins after the SIGHUP: give it up to 10 s on a busy machine
		i=0
		while ubus list segap >/dev/null 2>&1 && [ $i -lt 10 ]; do sleep 1; i=$((i + 1)); done
		check "the links to the storage's LuCI went with it (the pages stay on the storage), rpcd dropped segap" sh -c '[ ! -L /usr/share/rpcd/ucode/segap.uc ] && [ ! -e /www/luci-static/resources/segap ] && [ ! -e /www/luci-static/resources/view/segap ] && [ -d /mnt/usb/segap/luci/root ] && ! ubus list segap >/dev/null 2>&1'
		rm -rf /mnt/usb /mnt/flash /srv/sd /tmp/lt
	else
		say "  (no segap-launcher ipk to check)"
	fi
fi

say ""
[ -n "$FORCED" ] && say "dependencies forced (not in the image or its feed):$FORCED"
if [ $failed -gt 0 ]; then
	say "package checks: $failed of $checks FAILED"
	exit 1
fi
say "package checks: all $checks passed"
