#!/bin/bash
# The first network on a machine that systemd-networkd runs, as Armbian does with netplan, without NetworkManager: a device gets an
# address and the internet, a restart of networkd leaves the access point and SegAP's rules alone, another connection comes and
# goes, "stop" puts everything back, and after a restart of the machine all of it is there again. The Pi's own Wi-Fi is connected
# by wpa_supplicant@wlan0, and SegAP must not take that radio.
# limit: 700
. /lab/guest/lib.sh
C=$(config '{}' "$(network 1 first-password)")
both() { online && ip route | grep -q '^default via 10.77.0.1 dev wlan0'; }
rules() { ip rule | grep -vE '^(0|32766|32767):'; }
of_segap() { networkctl list --no-legend --no-pager | awk '$2 ~ /^(br-sg|segap-|wlan1$)/ {print $5}' | sort -u | tr '\n' ' '; } # networkd's word for each
files() { find /etc/systemd /run/systemd/network -name '*segap*' 2> /dev/null | grep -v '\.service' | sort; }

case $PHASE in
1)
	until_ 20 online || fail "the machine has no connection"
	apt-get remove -y network-manager > /run/lab/apt.log 2>&1 || fail "NetworkManager can't be removed: $(tail -n 2 /run/lab/apt.log)"
	# As netplan writes them, for "e*" and the Wi-Fi.
	mkdir -p /etc/systemd/network
	printf '[Match]\nName=e*\n\n[Network]\nDHCP=ipv4\nLinkLocalAddressing=ipv6\n\n[DHCP]\nRouteMetric=100\nUseMTU=true\n' > /etc/systemd/network/10-netplan-all-eth-interfaces.network
	printf '[Match]\nName=wlan0\n\n[Network]\nDHCP=ipv4\nLinkLocalAddressing=ipv6\n\n[DHCP]\nRouteMetric=600\nUseMTU=true\n' > /etc/systemd/network/10-netplan-wlan0.network
	chmod 644 /etc/systemd/network/*.network
	printf 'network={\n ssid="HomeNet"\n psk="home-password"\n}\n' > /etc/wpa_supplicant/wpa_supplicant-wlan0.conf
	rm -f /etc/resolv.conf; echo 'nameserver 10.77.0.1' > /etc/resolv.conf
	systemctl unmask systemd-networkd.service systemd-networkd.socket > /dev/null 2>&1
	yes_ "systemd-networkd takes NetworkManager's place" systemctl enable systemd-networkd.service wpa_supplicant@wlan0.service
	reboot_ ;;
2)
	yes_ "networkd connects the cable and the Pi's own Wi-Fi" until_ 60 both
	is "NetworkManager isn't there" "$(command -v nmcli)$(systemctl is-active NetworkManager)" inactive
	until_ 20 ctl ping || fail "segapd doesn't answer"
	is "SegAP has written nothing yet" "$(files)" ""
	# What it is about: networkd deletes the rules of other programs.
	ip rule add from 192.0.2.9 lookup 4242 pref 30001
	systemctl restart systemd-networkd
	yes_ "without SegAP's settings networkd deletes a rule that isn't its own" until_ 20 sh -c '! ip rule | grep -q 4242'
	host cable eth1 on; until_ 30 sh -c 'ip route | grep -q "^default via 10.78.0.1"'; host cable eth1 off # its first time leaves an address
	until_ 30 both
	sleep 3
	snapshot $T/before; networkctl list --no-legend --no-pager | awk '{print $2, $4, $5}' > $T/net-before

	echo "== the first network"
	yes_ "SegAP finds two free radios" sh -c "segapd ctl platform_get | jq -e '[.radios[] | select(.bus == \"usb\" and .apVlan and .inUse == \"\")] | length == 2'"
	is "and that the third is in use" "$(ctl platform_get | jq -r '.radios[] | select(.netdev == "wlan0") | .inUse != ""')" true
	yes_ "a network, applied and confirmed" setup "$C" "$PLATFORM"
	yes_ "the access point is up" ap_up 2g
	is "not on the Pi's own radio" "$(iw dev segap-2g info | awk '/wiphy/ {print $2}')" "$(iw dev wlan1 info | awk '/wiphy/ {print $2}')"
	is "which is still connected" "$(iw dev wlan0 link | awk '/SSID/ {print $2}')" HomeNet
	yes_ "a device joins and gets an address" join c1 first-password
	# (SegAP lets a new address through within 2 seconds: a first question before that is lost, and asked again after 5.)
	is "it reaches the internet by name" "$(get c1 internet.test 12)" "inet 203.0.113.2"
	is "networkd manages nothing of SegAP's" "$(of_segap)" "unmanaged "
	note "SegAP's files: $(files | tr '\n' ' ')"
	yes_ "the Pi's connections are as before" both

	echo "== networkd starts anew"
	rules > $T/rules; yes_ "SegAP has rules of its own ($(grep -c . $T/rules))" grep -q . $T/rules
	in_ c1 setsid ping -i 0.2 198.51.100.10 > $T/ping 2>&1 < /dev/null &
	sleep 1
	systemctl restart systemd-networkd; sleep 4
	networkctl reload; sleep 3
	pkill -INT -f 'ping -i 0.2'; sleep 0.5
	note "$(grep loss $T/ping)"
	is "the device's internet didn't notice" "$(sed -n 's/.* \([0-9]*\)% packet loss.*/\1/p' $T/ping)" 0
	is "SegAP's rules are all there" "$(rules)" "$(cat $T/rules)"
	is "networkd still manages nothing of SegAP's" "$(of_segap)" "unmanaged "
	yes_ "another device joins" join c2 first-password
	none_ "and is kept apart from the first" c1 c2

	echo "== another connection comes and goes"
	host cable eth1 on
	yes_ "networkd sets it up" until_ 30 sh -c 'ip route | grep -q "^default via 10.78.0.1"'
	is "SegAP's rules are still there" "$(rules)" "$(cat $T/rules)"
	is "the device has the internet" "$(get c1 198.51.100.10 | cut -d' ' -f1)" inet
	host cable eth0 off
	yes_ "without the first it goes on over another" until_ 30 eval 'get c1 198.51.100.10 2 | grep -q inet'
	host cable eth0 on; host cable eth1 off
	until_ 30 both
	at=$(date +%s)
	yes_ "and back" until_ 12 eval '[ "$(get c1 198.51.100.10 2)" = "inet 203.0.113.2" ]'
	note "after $(($(date +%s) - at)) s (SegAP looks at the connections every 5 seconds)"

	echo "== stop"
	yes_ "stop" ctl stop
	leave c1; leave c2; sleep 5
	snapshot $T/after; networkctl list --no-legend --no-pager | awk '{print $2, $4, $5}' > $T/net-after
	is "no file of SegAP's is left" "$(files)" ""
	same "everything is as before the first start" $T/before $T/after
	same "in networkd's list as well" $T/net-before $T/net-after
	yes_ "start" ctl start
	reboot_ ;;
3)
	yes_ "after a restart of the machine the access point is there" until_ 90 ap_up 2g
	yes_ "and the Pi's connections" until_ 30 both
	yes_ "a device joins" join c1 first-password
	is "and has the internet" "$(get c1 internet.test 12)" "inet 203.0.113.2"
	is "networkd manages nothing of SegAP's" "$(of_segap)" "unmanaged "
	leave c1 ;;
esac
end
