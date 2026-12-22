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
	expect_mode /lib/upgrade/keep.d/segap 644
	expect_mode /etc/segap 700
	check "segapd is a 32-bit little-endian MIPS ELF" elf_is /usr/sbin/segapd 7f454c460101 0800
	check "conffiles lists /etc/segap/config.json" grep -qx /etc/segap/config.json /usr/lib/opkg/info/segap.conffiles
	check "postinst enabled the service (S99/K10 links)" sh -c '[ -L /etc/rc.d/S99segap ] && [ -L /etc/rc.d/K10segap ]'
	check "no config was created at install (nothing starts before setup)" sh -c '[ ! -e /etc/segap/config.json ]'
	for s in /etc/init.d/segap /etc/hotplug.d/net/30-segap /usr/lib/opkg/info/segap.postinst /usr/lib/opkg/info/segap.prerm; do
		check "sh -n $s" sh -n "$s"
	done
	check "no CR in the scripts" sh -c '! grep -l "$(printf "\r")" /etc/init.d/segap /etc/hotplug.d/net/30-segap /usr/lib/opkg/info/segap.postinst /usr/lib/opkg/info/segap.prerm'
fi
for f in /usr/share/rpcd/ucode/segap.uc /usr/share/rpcd/acl.d/luci-app-segap.json /usr/share/luci/menu.d/luci-app-segap.json \
	/www/luci-static/resources/segap/common.js /www/luci-static/resources/view/segap/status.js \
	/www/luci-static/resources/view/segap/networks.js /www/luci-static/resources/view/segap/wifi.js \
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
	calls=$(grep -c '^hotplug' "$STUB_LOG" 2>/dev/null)
	if [ "$calls" = 2 ] && grep -q 'hotplug ACTION=add DEVICENAME=wlan0-v1' "$STUB_LOG" && grep -q 'DEVICENAME=wlan1-v8' "$STUB_LOG"; then
		pass "segapd hotplug runs for add of wlan*-v<n> only (2 of 5 events)"
	else
		fail "hotplug calls" "$(cat "$STUB_LOG" 2>/dev/null)"
	fi
	kill "$SOCK_PID" 2>/dev/null; rm -f /var/run/segapd.sock
fi

say "== rpcd plugin (ubus object segap)"
pgrep -x ubusd >/dev/null || { /sbin/ubusd -s /var/run/ubus/ubus.sock >/dev/null 2>&1 & sleep 1; }
/sbin/rpcd -s /var/run/ubus/ubus.sock -t 30 >/dev/null 2>&1 &
sleep 2
methods=$(ubus -v list segap 2>/dev/null | sed -n 's/^[[:space:]]*"\([a-z_]*\)":.*/\1/p' | sort | tr '\n' ' ')
if [ "$methods" = "apply config_get confirm logs rollback start status stop validate " ]; then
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
for m in status config_get logs; do
	[ "$(access segapro $m)" = true ] || ro_ok=0
	[ "$(access segaprw $m)" = true ] || rw_ok=0
done
for m in validate apply confirm rollback start stop; do
	[ "$(access segapro $m)" = false ] || ro_ok=0
	[ "$(access segaprw $m)" = true ] || rw_ok=0
done
[ $ro_ok = 1 ] && pass "read ACL: status, config_get, logs only" || fail "read ACL is not status, config_get, logs only"
[ $rw_ok = 1 ] && pass "write ACL: validate, apply, confirm, rollback, start, stop" || fail "write ACL does not grant the write methods"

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
		check "package files are gone" sh -c '[ ! -e /usr/sbin/segapd ] && [ ! -e /etc/init.d/segap ] && [ ! -e /etc/hotplug.d/net/30-segap ]'
		check "the settings stay (/etc/segap/config.json)" grep -q kept /etc/segap/config.json
	fi
fi

say ""
[ -n "$FORCED" ] && say "dependencies forced (not in the image or its feed):$FORCED"
if [ $failed -gt 0 ]; then
	say "package checks: $failed of $checks FAILED"
	exit 1
fi
say "package checks: all $checks passed"
