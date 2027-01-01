#!/bin/bash
# The package on a Pi without SegAP: installed with install.sh from a local copy of a release, upgraded as the web page does it,
# a new version that doesn't work, the power cut in the middle of an upgrade, removed, installed again, purged.
# limit: 1000
# disk: bare
. /lab/guest/lib.sh
eval "$(sed -n '/^# github:/,$p' /lab/package/lib.sh)" # its stand-in for GitHub, with releases and changed packages
A=$(dpkg-deb -f /lab/segap.deb Version)
B=$(for f in /lab/release/segap_*.deb; do dpkg-deb -f "$f" Version; done | sort -V | tail -n 1)
BAD=9.9.8-1
C=$(config '{}' "$(network 1 first-password)")
hub() { github; sleep 0.5; } # /tmp is empty after a restart
releases() {
	release "$A" /lab/segap.deb
	release "$B" "/lab/release/segap_${B}_amd64.deb"
	mkdir -p /tmp/hub/api
	jq -nc --arg a "$A" --arg b "$B" '[$b, $a] | map({tag_name: ("linux-v" + .), draft: false, prerelease: false, published_at: "2026-12-01T00:00:00Z", assets: []})' > /tmp/hub/api/page1
}
version() { dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap 2>/dev/null; }
upgrade() { ctl upgrade_release "{\"version\":\"$1\"}"; }
ended() { until_ "$1" sh -c "segapd ctl upgrade_status | jq -e '.running == false'"; }
result() { jq -r "$1" /var/lib/segap-root/upgrade/result.json; }
works() { [ "$(get c1 198.51.100.10 2)" = "inet 203.0.113.2" ]; }
# etc: the contents of all settings, but SegAP's own, the accounts' (which are compared by themselves), and what this test
# writes: its GitHub's name and certificate, and the devices' DNS servers.
etc() { find /etc -xdev -type f ! -iname '*segap*' ! -path '/etc/segap*' ! -path /etc/hosts ! -path /etc/ssl/certs/ca-certificates.crt ! -path '/etc/netns/*' ! -name 'passwd*' ! -name 'group*' ! -name 'shadow*' ! -name 'gshadow*' ! -name 'sub[ug]id*' -print0 | sort -z | xargs -0 sha256sum; find /etc -xdev -type l ! -iname '*segap*' -printf '%p -> %l\n' | sort; }
files() { find /etc /usr /var/lib /var/cache /run -xdev \( -path /run/lab -o -path /run/udev -o -path /run/log -o -path /run/systemd -o -path '/run/NetworkManager*' -o -path '/var/lib/dpkg/*' -o -path '/var/lib/NetworkManager/*' -o -path '/var/cache/apt/*' -o -path '/var/lib/apt/*' \) -prune -o -iname '*segap*' -print | sort; }

# cut_at <phase>: the version from before, an upgrade, and the power goes in that phase of it (internal/linux/debup/run.sh).
cut_at() {
	dpkg -i /lab/segap.deb > /dev/null 2>&1 && until_ 60 ap_up 2g || fail "$A doesn't run"
	yes_ "an upgrade from $A begins" upgrade "$B"
	until_ 100 grep -q "$1" /var/lib/segap-root/upgrade/phase || fail "it never came to '$1'"
	note "the power goes while it is $(cat /var/lib/segap-root/upgrade/phase)"
	power_cut
}
after_cut() {
	# The journal is gone, SegAP's own copy of its log is not.
	yes_ "SegAP still has its log from before the power cut" until_ 60 sh -c "segapd ctl logs_before | jq -e --arg up '$(uptime -s)' '.lines | map(select(.[0:19] < \$up and contains(\"segapd running\"))) | length > 0'"
	is "for its own user only" "$(stat -c '%a %U' /var/lib/segap/segapd.log)" "600 segapduser"
	no_ "without a password" grep -qF first-password /var/lib/segap/segapd.log
	yes_ "after it the upgrade ends by itself" until_ 240 sh -c '! ls /var/lib/segap-root/upgrade/plan'
	note "$(result .message)"
	case "$(version)" in
	"ii $A" | "ii $B") pass "one version is installed completely ($(version))" ;;
	*) fail "installed: $(version)" ;;
	esac
	is "its files are whole" "$(dpkg --verify segap 2>&1)" ""
	yes_ "the network is back" until_ 90 ap_up 2g
	yes_ "a device joins" join c1 first-password
	yes_ "and has the internet" until_ 20 works
	yes_ "the settings are the same" cmp /etc/segap/config.json $T/config
}

case $PHASE in
1)
	until_ 20 online || fail "the Pi has no connection"
	hub; releases
	# As on Raspberry Pi OS: the journal is only in memory.
	mkdir -p /etc/systemd/journald.conf.d && printf '[Journal]\nStorage=volatile\n' > /etc/systemd/journald.conf.d/lab.conf
	systemctl restart systemd-journald
	ip link add dummy9 address 02:00:00:00:00:99 type dummy # so that NetworkManager has something of its own to keep
	snapshot $T/before
	etc > $T/etc-before
	files > $T/files-before; getent passwd | sort > $T/users-before; getent group | sort >> $T/users-before

	echo "== install.sh"
	SEGAP_TEST=1 sh /lab/release/install.sh --dry-run > $T/dry 2>&1; is "a dry run" "$? $(version)" "0 "
	setsid sh -c "SEGAP_TEST=1 sh -s -- --version $A" < /lab/release/install.sh > $T/install 2>&1; rc=$?
	sed 's/^/     | /' $T/install | tail -n 25
	is "it installs $A" "$rc $(version)" "0 ii $A"
	is "the service runs" "$(systemctl is-active segap segap-root | tr '\n' ' ')" "active active "
	yes_ "it names the page's address" grep -q "https://$(own_ip eth0):8443" $T/install
	is "the page answers there" "$(in_ nas curl -sk -m 5 -o /dev/null -w '%{http_code}' "https://$(own_ip eth0):8443/")" 200
	is "with the certificate it printed" "$(sed -n 's/.*SHA-256 //p' $T/install | tr -d ':' | tr a-z A-Z)" \
		"$(in_ nas openssl s_client -connect "$(own_ip eth0):8443" < /dev/null 2> /dev/null | openssl x509 -noout -fingerprint -sha256 | sed 's/.*=//' | tr -d ':')"
	yes_ "and a setup code" grep -qE 'Setup code: +[A-Z0-9-]{8,}' $T/install
	snapshot $T/installed
	grep -vE '^segap|50-segap' $T/installed > $T/i
	same "no network setting has changed" $T/before $T/i

	echo "== a network, and an upgrade"
	yes_ "a network" setup "$C" "$PLATFORM"
	yes_ "a device joins" join c1 first-password
	snapshot $T/running
	is "the comparison sees a running SegAP, in every part" "$(for p in links addresses rules routes nft sysctls NetworkManager radios services programs; do
		sed -n "/^== $p\$/,/^== /p" $T/before | grep -v '^==' > $T/p1; sed -n "/^== $p\$/,/^== /p" $T/running | grep -v '^==' > $T/p2
		[ -s $T/p2 ] && ! cmp -s $T/p1 $T/p2 || echo $p; done)" ""
	cp /etc/segap/config.json $T/config
	yes_ "$A finds the newer versions" sh -c "segapd ctl upgrade_releases | jq -e '.releases | map(.version) | index(\"$B\")'"
	at=$(date +%s)
	yes_ "the upgrade to $B begins" upgrade "$B"
	yes_ "and ends" ended 240
	is "well" "$(result '[.ok, .installed, .rolledBack, .running, .etcKept] | map(tostring) | join(" ")') $(version)" "true $B false true true ii $B"
	yes_ "the network is back" until_ 60 ap_up 2g
	yes_ "and the device, by itself" until_ 60 works
	note "$(($(date +%s) - at)) s from the click until the device had the internet again"
	yes_ "the settings are the same" cmp /etc/segap/config.json $T/config

	echo "== a new version that doesn't work"
	variant "/lab/release/segap_${B}_amd64.deb" $BAD /tmp/bad.deb 'printf "#!/bin/sh\ncase \$1 in version) echo 9.9.8-1 ;; *) exit 1 ;; esac\n" > usr/sbin/segapd'
	release $BAD /tmp/bad.deb
	yes_ "it begins" upgrade $BAD
	yes_ "it ends" until_ 300 sh -c "jq -e '.to == \"$BAD\"' /var/lib/segap-root/upgrade/result.json && ! ls /var/lib/segap-root/upgrade/plan"
	note "$(result .message)"
	is "the version from before is back" "$(result '[.ok, .rolledBack, .running] | map(tostring) | join(" ")') $(version)" "false true true ii $B"
	yes_ "the network too" until_ 60 ap_up 2g
	yes_ "and the device" until_ 90 works
	yes_ "the settings are the same" cmp /etc/segap/config.json $T/config

	echo "== the power goes in the middle of an upgrade"
	cut_at installing ;;
2)
	after_cut
	hub; releases
	cut_at checking ;;
3)
	after_cut
	is "when the new version was installed already, it stays" "$(version)" "ii $B"
	# What follows is then always the same, wherever the power went: NetworkManager starts with the radio in SegAP's hands.
	reboot_ ;;
4)
	yes_ "after a restart the network is back" until_ 90 ap_up 2g
	is "NetworkManager hasn't touched the radio since" "$(cat /proc/sys/net/ipv6/conf/wlan1/{accept_ra,addr_gen_mode} | tr '\n' ' ')" "1 0 "
	join c1 first-password > /dev/null

	echo "== removed"
	yes_ "apt remove" apt-get remove -y segap
	leave c1
	is "it is" "$(version | cut -c1-2)" rc
	yes_ "the settings stay" cmp /etc/segap/config.json $T/config
	is "no process of it is left" "$(ps -eo args= | grep -E '[s]egapd|[h]ostapd .*segap|[d]nsmasq .*segap|[n]ft monitor')" ""
	sleep 5
	ip link add dummy9 address 02:00:00:00:00:99 type dummy
	snapshot $T/removed
	same "the Pi's network is as before the installation" $T/before $T/removed

	echo "== installed again, over its old settings"
	yes_ "dpkg -i" dpkg -i "/lab/release/segap_${B}_amd64.deb"
	yes_ "the network is there again" until_ 60 ap_up 2g
	yes_ "with its password" join c1 first-password

	echo "== purged while it runs"
	yes_ "apt purge" apt-get purge -y segap
	leave c1
	is "it is gone" "$(version)" ""
	files > $T/files-after; getent passwd | sort > $T/users-after; getent group | sort >> $T/users-after
	same "no file of it is left" $T/files-before $T/files-after
	same "nor an account" $T/users-before $T/users-after
	etc > $T/etc-after
	same "and no other setting in /etc has changed" $T/etc-before $T/etc-after
	sleep 5
	snapshot $T/purged
	same "the Pi's network is as before the installation" $T/before $T/purged ;;
esac
end
