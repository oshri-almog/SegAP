#!/bin/bash
# A first installation on a Pi that is reached only over its network: hostapd is masked, a cable profile and a NetworkManager file of
# somebody's own are there, and SegAP comes from a file, with apt. A timer of the user's removes it and restarts the Pi when nobody can
# reach it any more and winds the timer up again.
# limit: 600
# disk: bare
. /lab/guest/lib.sh
C=$(config '{}' "$(network 1 first-password)")
case $PHASE in
1)
	until_ 20 online || fail "the Pi has no connection"
	systemctl mask hostapd.service > /dev/null 2>&1
	nmcli connection add type ethernet con-name test-cable ifname '*' 802-3-ethernet.mac-address "$(cat /sys/class/net/eth0/address)" ipv4.route-metric 50 ipv6.method disabled > /dev/null
	nmcli -w 20 connection up test-cable > /dev/null; until_ 20 online
	printf '[device-test]\nmatch-device=mac:%s,mac:%s\nmanaged=0\n' $AP1_MAC $AP2_MAC > /etc/NetworkManager/conf.d/90-test.conf
	nmcli general reload conf
	yes_ "the Pi's own Wi-Fi connects" own_wifi
	reboot_ ;; # NetworkManager keeps to a new file completely only from the next start on
2)
	yes_ "after a restart the Pi has both connections" until_ 60 sh -c 'ip route | grep -q "^default.*eth0" && ip route | grep -q "^default.*wlan0"'
	sleep 20; snapshot $T/before
	mkdir /tmp/x; dpkg-deb -x /lab/segap.deb /tmp/x; is "the program runs before it is installed" "$(/tmp/x/usr/sbin/segapd version)" "$(dpkg-deb -f /lab/segap.deb Version)"
	yes_ "installer's look" sh -c 'SEGAP_TEST=1 sh /lab/release/install.sh --dry-run'
	cat > /etc/systemd/system/segap-rescue.service <<-'END'
		[Unit]
		Description=Removes SegAP and restarts, unless somebody rearms or stops segap-rescue.timer
		[Service]
		Type=oneshot
		ExecCondition=/usr/bin/test -x /usr/sbin/segapd
		ExecStart=-/usr/bin/timeout 400 /usr/bin/dpkg --remove segap
		ExecStart=/usr/bin/systemctl --no-block reboot
	END
	cat > /etc/systemd/system/segap-rescue.timer <<-'END'
		[Timer]
		OnActiveSec=100
		AccuracySec=1
		[Install]
		WantedBy=timers.target
	END
	systemctl daemon-reload; yes_ "the rescue is armed" systemctl enable --now segap-rescue.timer
	yes_ "apt installs it from the file" env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --no-remove /lab/segap.deb
	is "the services" "$(systemctl is-active segap segap-root | tr '\n' ' ')$(systemctl is-enabled hostapd)" "active active masked"
	snapshot $T/installed; grep -vE '^segap|50-segap' $T/installed > $T/i
	same "no network setting has changed" $T/before $T/i
	yes_ "rearmed" systemctl restart segap-rescue.timer
	yes_ "a network" setup "$C" "$PLATFORM"
	yes_ "a device joins" join c1 first-password
	echo "== nobody comes"
	echo "$failed" > $T/failed; sync; echo "PHASE 3 FOLLOWS"; sleep 160; fail "no rescue" ;;
3)
	is "SegAP is gone" "$(dpkg-query -W -f '${db:Status-Status}' segap)" config-files
	yes_ "the cable works" until_ 40 online
	yes_ "and the own Wi-Fi" until_ 40 sh -c 'ip route | grep -q "dev wlan0"'
	is "by the same profile" "$(nmcli -g NAME connection show --active | grep -c test-cable)" 1
	sleep 20; snapshot $T/s; grep -v segap-rescue $T/s > $T/after
	same "the network is as before (after a restart)" $T/before $T/after
	sleep 100
	yes_ "it doesn't restart again" test "$(cut -d. -f1 /proc/uptime)" -gt 110
	is "hostapd is still masked" "$(systemctl is-enabled hostapd)" masked ;;
esac
end
