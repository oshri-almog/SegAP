#!/bin/bash
# The Pi is on the home network twice, by cable and by its own Wi-Fi. Both answer when the home router asks for either address, so
# the router now and then sends the Wi-Fi's packets over the cable. That is no fault of SegAP's: the guard must not undo a change for it.
# limit: 700
. /lab/guest/lib.sh
C=$(config '{}' "$(network 1 first-password)")
TWO=$(config '{}' "$(network 1 first-password)" "$(network 2 second-password)")
wlan_ping() { ping -n -q -c 1 -W 1 -I wlan0 10.77.0.1; }
until_ 20 online || fail "the Pi has no connection"
yes_ "the Pi's own Wi-Fi connects, too" own_wifi
until_ 20 sh -c 'ip route | grep -q "^default via 10.77.0.1 dev wlan0"'
is "two ways to the same router" "$(ip route | grep -c '^default via 10.77.0.1 ')" 2
yes_ "SegAP starts" setup "$C" "$PLATFORM"
WLAN=$(own_ip wlan0) CABLE=$(cat /sys/class/net/eth0/address)

# stray <seconds>: the router takes the cable's MAC for the Wi-Fi's address, whenever it has learned the right one again.
stray() {
	local end=$(($(date +%s) + $1)) lost=0 all=0 n=0
	while [ "$(date +%s)" -lt $end ]; do
		if [ $((n % 60)) = 0 ]; then ip -n home neigh replace "$WLAN" lladdr "$CABLE" dev br0 nud stale; fi
		n=$((n + 1)) all=$((all + 1))
		wlan_ping > /dev/null 2>&1 || lost=$((lost + 1))
		[ $((n % 10)) != 0 ] || note "$(date +%T) lost $lost of $all; $(ip -s -4 neigh show to 10.77.0.1 dev wlan0)"
		sleep 0.5
	done
	note "$lost of $all pings over the Wi-Fi had no answer"
}
echo "== the first start's time (150 s, as it set the country)"
stray 160
yes_ "SegAP still runs" ap_up 2g
is "and has nothing to complain about" "$(state '.error // ""')" ""
settled
echo "== a change"
yes_ "a second network" change "$TWO"
stray 70
is "it stays" "$(ctl config-get | jq '.config.groups | length')" 2
is "nothing was undone" "$(state '.error // ""')" ""
yes_ "a device joins it" join c2 second-password
end
