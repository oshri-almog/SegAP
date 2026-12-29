#!/bin/bash
# Radios: the Pi's own Wi-Fi has a profile that fits every radio, and must stay on its own; an adapter is pulled out and put in;
# NetworkManager starts anew; the names of the access points stay; SegAP on the Pi's own radio gives it back when the cable goes.
# limit: 700
. /lab/guest/lib.sh
C=$(config '{"bands": ["2g", "5g"]}' "$(network 1 first-password)" "$(network 2 second-password)")
own_net() { [ "$(iw dev wlan0 link | awk '/SSID/ {print $2}')" = HomeNet ]; }
case $PHASE in
1)
	until_ 20 online || fail "the Pi has no connection"
	yes_ "the Pi's own Wi-Fi connects" own_wifi
	yes_ "SegAP takes the other two radios" setup "$C" "$BOTH"
	reboot_ ;;
2 | 3)
	yes_ "restart $((PHASE - 1)): the access points are back" until_ 60 eval 'ap_up 2g && ap_up 5g'
	yes_ "the Pi's Wi-Fi is on its own radio" until_ 30 own_net
	is "NetworkManager leaves SegAP's radios alone" "$(nmcli -t -f DEVICE,STATE device | grep -E '^(wlan[12]|segap|br-sg)' | grep -vc unmanaged)" 0
	is "the access points are on the adapters" "$(iw dev segap-2g info | awk '/wiphy/ {print $2}') $(iw dev segap-5g info | awk '/wiphy/ {print $2}')" \
		"$(iw dev wlan1 info | awk '/wiphy/ {print $2}') $(iw dev wlan2 info | awk '/wiphy/ {print $2}')"
	yes_ "a device joins" join c1 first-password
	is "and has the internet" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
	[ $PHASE = 3 ] || reboot_

	echo "== names"
	for d in segap-2g segap-5g; do note "udev says of $d: $(udevadm info -q property "/sys/class/net/$d" | grep -E '^(ID_NET_|ID_BUS|ID_PATH)' | tr '\n' ' ')"; done
	is "udev renamed nothing" "$(ls /sys/class/net | grep -c '^wlx')" 0

	echo "== NetworkManager starts anew"
	watch c1 10.99.1.1 $T/nm
	in_ c1 setsid ping -i 0.2 10.99.1.1 > $T/ping 2>&1 < /dev/null &
	sleep 1
	systemctl restart NetworkManager
	yes_ "the Pi's connections return" until_ 40 eval 'online && ip route | grep -q "dev wlan0"'
	pkill -INT -f 'ping -i 0.2'
	sleep 0.5
	is "the access point didn't notice" "$(sed -n 's/.* \([0-9]*\)% packet loss.*/\1/p' $T/ping)" 0
	watched $T/nm > /dev/null
	is "still nothing of SegAP is managed" "$(nmcli -t -f DEVICE,STATE device | grep -E '^(wlan[12]|segap|br-sg)' | grep -vc unmanaged)" 0
	is "a device has the internet" "$(get c1 198.51.100.10)" "inet 203.0.113.2"

	echo "== the cable goes"
	host cable eth0 off
	yes_ "the device's internet goes on over the Pi's own Wi-Fi" until_ 30 eval 'get c1 198.51.100.10 2'
	host cable eth0 on
	until_ 30 online

	echo "== an adapter is pulled out"
	yes_ "a device on 5 GHz" join c2 second-password "" 5g
	unplug $AP2_MAC
	yes_ "SegAP sees it" until_ 40 sh -c "segapd ctl status | jq -e '[.radios[] | select(.band == \"5g\" and .up)] == []'"
	note "$(state '.warnings | join(" | ")')"
	is "the other access point goes on" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
	leave c2
	sleep 5
	plug $AP2_MAC > /dev/null
	at=$(date +%s)
	yes_ "it is put in again: the access point returns" until_ 90 ap_up 5g
	note "after $(($(date +%s) - at)) s"
	yes_ "and takes the device" join c2 second-password "" 5g
	is "with the internet" "$(get c2 198.51.100.10)" "inet 203.0.113.2"
	is "the ports are in the right bridges" "$(for b in 2g 5g; do for n in 1 2; do basename "$(readlink /sys/class/net/segap-$b-v$n/master)"; done; done | tr '\n' ' ')" "br-sg-g1 br-sg-g2 br-sg-g1 br-sg-g2 "
	none_ "and its devices are kept apart there too" c2 c1
	unplug $AP1_MAC; unplug $AP2_MAC
	yes_ "both are pulled out" until_ 40 sh -c "segapd ctl status | jq -e '[.radios[] | select(.up)] == []'"
	is "segapd still runs" "$(systemctl is-active segap)" active
	plug $AP1_MAC > /dev/null; plug $AP2_MAC > /dev/null
	yes_ "both return" until_ 90 eval 'ap_up 2g && ap_up 5g'
	yes_ "a device joins" join c1 first-password

	echo "== an adapter that comes later than segapd"
	ctl stop > /dev/null
	systemctl stop segap; unplug $AP1_MAC; unplug $AP2_MAC
	systemctl start segap; until_ 20 ctl ping
	ctl start > /dev/null
	sleep 3
	plug $AP1_MAC > /dev/null; plug $AP2_MAC > /dev/null
	yes_ "is taken then" until_ 90 eval 'ap_up 2g && ap_up 5g'
	reboot_ ;;
4)
	echo "== SegAP on the Pi's own radio, and the cable goes"
	until_ 60 ap_up 2g
	settled 200
	P=$(jq -nc --arg a $OWN_MAC '{country: "DE", radios: {"2g": $a}}')
	yes_ "with a cable it may have it" setup "$(config '{}' "$(network 1 first-password)")" "$P"
	is "it is on wlan0's radio" "$(iw dev segap-2g info | awk '/wiphy/ {print $2}')" "$(iw dev wlan0 info | awk '/wiphy/ {print $2}')"
	settled 200
	host cable eth0 off
	yes_ "without the cable the Pi gets its Wi-Fi back" until_ 150 sh -c 'iw dev wlan0 link | grep -q HomeNet && ip route | grep -q "^default.*wlan0"'
	yes_ "and says why" sh -c "segapd ctl status | jq -r '.state, .error' | tee /dev/stderr | grep -q 'own Wi-Fi'"
	note "$(state '.state + ": " + (.error // "")')" ;;
esac
end
