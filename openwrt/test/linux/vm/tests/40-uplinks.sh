#!/bin/bash
# The Pi's own connections come, go and move: a start before the router answers, a second connection, one that has the
# addresses of a SegAP network (while it runs, and at the start of the Pi), a network that is tied to one of them.
# limit: 700
. /lab/guest/lib.sh
N1=$(network 1 first-password)
HOME_SAYS="inet 203.0.113.2" LAN2_SAYS="inet 203.0.113.6"
# goes_by <device> <answer> [seconds]: the device reaches the internet, and over that connection.
goes_by() { until_ "${3:-30}" eval "[ \"\$(get $1 198.51.100.10 2)\" = '$2' ]"; }

case $PHASE in
1)
	until_ 20 online || fail "the Pi has no connection"
	yes_ "one network runs" setup "$(config '{}' "$N1")" "$PLATFORM"
	host cable eth0 off
	reboot_ ;;
2)
	is "the Pi starts without any connection" "$(ip route show default | wc -l)" 0
	yes_ "SegAP starts all the same" until_ 60 ap_up 2g
	note "the access point was up $(cut -d. -f1 /proc/uptime) s after the start of the Pi"
	yes_ "a device joins" join c1 first-password
	no_ "it has no internet" get c1 198.51.100.10
	host cable eth0 on
	at=$(date +%s)
	yes_ "with the cable in it has" goes_by c1 "$HOME_SAYS" 40
	note "$(($(date +%s) - at)) s after the cable"
	is "by name too" "$(get c1 internet.test)" "$HOME_SAYS"
	sleep 65
	yes_ "after the guard's minute everything still runs" goes_by c1 "$HOME_SAYS" 5
	is "SegAP reports no error" "$(state '.state + (.error // "")')" running

	echo "== a second connection"
	# As on Raspberry Pi OS the one wired profile is eth0's: a second adapter needs one of its own.
	nmcli connection add type ethernet ifname eth1 con-name second ipv6.method disabled ipv4.route-metric 200 > /dev/null
	yes_ "eth1's cable goes in" host cable eth1 on
	yes_ "the Pi has two" until_ 20 sh -c '[ "$(ip route show default | wc -l)" = 2 ]'
	sleep 12
	is "the device still uses the first" "$(get c1 198.51.100.10)" "$HOME_SAYS"
	N2=$(network 2 second-password '{"uplink": "eth1", "uplinkStrict": true}')
	yes_ "a second network, only by eth1" change "$(config '{}' "$N1" "$N2")"
	yes_ "a device joins it" join c2 second-password
	yes_ "and uses eth1" goes_by c2 "$LAN2_SAYS"
	yes_ "the first one's doesn't" until_ 30 eval "[ \"\$(get c1 198.51.100.10 2)\" = '$HOME_SAYS' ]"
	host cable eth1 off
	yes_ "without eth1 it has nothing" until_ 20 sh -c '! ip netns exec c2 curl -s -m 2 http://198.51.100.10/'
	is "but still the home: that is a switch of its own" "$(get c2 10.77.0.10 | cut -d' ' -f1)" nas
	is "the first network isn't concerned" "$(get c1 198.51.100.10)" "$HOME_SAYS"
	host cable eth1 on
	yes_ "with eth1 it goes on" goes_by c2 "$LAN2_SAYS" 40
	host cable eth0 off
	yes_ "without eth0 the first network moves to eth1" goes_by c1 "$LAN2_SAYS" 40
	host cable eth0 on
	yes_ "and back" goes_by c1 "$HOME_SAYS" 60
	host cable eth1 off
	until_ 10 sh -c '! ip route | grep -q eth1'

	echo "== a connection with a network's addresses"
	SAME=$(network 2 second-password '{"gateway": "10.78.0.1", "dhcpStart": "10.78.0.50", "dhcpEnd": "10.78.0.60", "dns1": "10.78.0.1"}')
	yes_ "a network with the addresses behind eth1" change "$(config '{}' "$N1" "$SAME")"
	yes_ "a device joins it" join c2 second-password
	is "its address" "$(addr c2 | cut -d. -f1-3)" 10.78.0
	yes_ "and has the internet" goes_by c2 "$HOME_SAYS"
	host cable eth1 on
	yes_ "eth1 comes: the network is suspended" until_ 40 sh -c "segapd ctl status | jq -e '.suspended.g2'"
	note "$(state .suspended.g2)"
	yes_ "the Pi reaches its new neighbour" until_ 20 curl -s -m 2 http://10.78.0.1/
	yes_ "the other network goes on" goes_by c1 "$HOME_SAYS" 40
	no_ "nobody joins the suspended one" join c3 second-password
	leave c3
	reboot_ ;;
3)
	yes_ "after a restart the first network is there" until_ 60 ap_up 2g
	yes_ "a device joins" join c1 first-password
	yes_ "and has the internet" goes_by c1 "$HOME_SAYS"
	yes_ "the other one is suspended" until_ 20 sh -c "segapd ctl status | jq -e '.suspended.g2'"
	yes_ "the Pi reaches the neighbour" curl -s -m 4 http://10.78.0.1/
	host cable eth1 off
	yes_ "without eth1 it returns" until_ 40 sh -c "segapd ctl status | jq -e '.suspended.g2 == null'"
	yes_ "a device joins it" join c2 second-password
	yes_ "and has the internet" goes_by c2 "$HOME_SAYS" ;;
esac
end
