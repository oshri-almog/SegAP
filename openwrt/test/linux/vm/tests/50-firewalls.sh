#!/bin/bash
# Beside other firewalls and servers: ufw before and after SegAP, "systemctl restart nftables" and "nft flush ruleset" with segapd
# running and dead, somebody else's DNS server on port 53, and a host at home that tries to get through the Pi into a VPN.
# limit: 800
. /lab/guest/lib.sh
C=$(config '{}' "$(network 1 first-password)" "$(network 2 second-password '{"uplinkLan": false}')")
works() { [ "$(get c1 198.51.100.10 2)" = "inet 203.0.113.2" ]; }
tables() { nft list tables | grep -cE 'inet (segap|sgfw)$'; }
# closed <when>: what a guest must not reach, with ufw or without.
closed() {
	no_ "$1: a guest doesn't reach the Pi" in_ c1 nc_ "$(own_ip eth0)" 22
	no_ "$1: nor SegAP's page" in_ c1 nc_ 10.99.1.1 8443
	no_ "$1: nor the other network" ping_ c1 10.99.2.1
}
case $PHASE in
1)
	until_ 20 online || fail "the Pi has no connection"
	services
	echo "== somebody else's DNS server"
	setsid dnsmasq -k --conf-file=/dev/null --no-resolv --address=/#/192.0.2.53 --no-dhcp-interface=* --pid-file=/run/lab/53.pid --log-facility=/run/lab/53.log > /dev/null 2>&1 < /dev/null &
	yes_ "is on port 53 of every address" until_ 5 sh -c 'ss -Hlun "sport = :53" | grep -q "0.0.0.0:53"'
	yes_ "two networks start beside it" setup "$C" "$PLATFORM"
	yes_ "a device joins" join c1 first-password
	yes_ "another too" join c2 second-password
	is "its names come from SegAP's server" "$(in_ c1 dig +short +time=2 +tries=1 @10.99.1.1 internet.test)" 198.51.100.10
	kill "$(cat /run/lab/53.pid)"

	echo "== a VPN of the Pi"
	ip netns add vpn; ip link add vpn0 type veth peer name eth0 netns vpn
	ip addr add 10.66.0.1/24 dev vpn0; ip link set vpn0 up
	ip -n vpn addr add 10.66.0.2/24 dev eth0; ip -n vpn link set eth0 up; ip -n vpn link set lo up; ip -n vpn route add default via 10.66.0.1
	yes_ "the Pi reaches it" ping -c 1 -W 1 10.66.0.2
	is "SegAP has switched routing on" "$(cat /proc/sys/net/ipv4/ip_forward)" 1
	ip -n nas route add 10.66.0.0/24 via "$(own_ip eth0)"
	no_ "a host at home doesn't get into it through the Pi" ping_ nas 10.66.0.2
	no_ "nor does a guest" ping_ c1 10.66.0.2
	no_ "nor does it get to a guest" ping_ vpn "$(addr c1)"
	systemctl kill -s STOP segap; nft delete table inet sgfw
	yes_ "without SegAP's firewall the host would" ping_ nas 10.66.0.2
	systemctl kill -s CONT segap
	yes_ "which is there again" until_ 10 nft list table inet sgfw
	no_ "and closes the way" ping_ nas 10.66.0.2

	echo "== the ruleset is flushed"
	at=$(date +%s%N); nft flush ruleset
	yes_ "both tables return" until_ 10 eval '[ "$(tables)" = 2 ]'
	note "after $((($(date +%s%N) - at) / 1000000)) ms"
	yes_ "a device works" until_ 10 works
	is "the access point went on" "$(systemctl show -P NRestarts,ActiveState segap-hostapd@2g | tr '\n' ' ' | grep -c active)" 1
	closed "after a flush"

	echo "== nftables.service"
	systemctl start nftables
	sleep 3
	old=$(systemctl show -P MainPID segap-hostapd@2g)
	systemctl restart nftables
	yes_ "its restart restarts the access point" until_ 40 eval '[ "$(systemctl show -P MainPID segap-hostapd@2g)" != "'"$old"'" ] && ap_up 2g && [ "$(tables)" = 2 ]'
	yes_ "a device is back" until_ 60 works
	closed "after its restart"
	systemctl stop nftables
	sleep 1
	[ "$(tables)" = 2 ] || ! ap_up 2g && pass "stopped: no access point without the tables" || fail "stopped: an access point without the tables"
	yes_ "segapd brings both back" until_ 60 eval 'ap_up 2g && [ "$(tables)" = 2 ]'
	yes_ "a device is back again" until_ 60 works

	echo "== the same without segapd"
	systemctl start nftables; until_ 60 eval 'ap_up 2g && [ "$(tables)" = 2 ]'; until_ 60 works
	systemctl kill -s STOP segap
	systemctl restart nftables
	sleep 2
	is "the tables are gone" "$(tables)" 0
	no_ "and so is the access point" ap_up 2g
	no_ "it can't be started without them" systemctl start segap-hostapd@2g
	no_ "a device has nothing" ping_ c1 10.99.1.1
	systemctl kill -s CONT segap
	yes_ "segapd is back: so is everything" until_ 60 works
	closed "after that"
	systemctl stop nftables; until_ 60 works

	echo "== ufw comes while SegAP runs"
	apt-get install -y --no-download --no-install-recommends ufw > /run/lab/apt.log 2>&1 || fail "ufw can't be installed: $(tail -n 2 /run/lab/apt.log)"
	ufw allow 22/tcp > /dev/null; ufw --force enable > /dev/null
	yes_ "it drops what it doesn't know" sh -c "iptables -S INPUT | grep -q -- '-P INPUT DROP'"
	yes_ "a device has the internet all the same" until_ 20 works
	leave c1
	yes_ "and gets an address" join c1 first-password
	is "and names" "$(in_ c1 dig +short +time=2 +tries=1 @10.99.1.1 internet.test)" 198.51.100.10
	closed "with ufw"
	no_ "ufw still closes the page to the home" in_ nas nc_ "$(own_ip eth0)" 8443
	yes_ "and leaves SSH open" in_ nas nc_ "$(own_ip eth0)" 22
	nft delete table inet sgfw; systemctl kill -s STOP segap
	nft delete table inet sgfw 2> /dev/null
	no_ "SegAP's openings in it open nothing without SegAP's firewall" get c1 198.51.100.10
	systemctl kill -s CONT segap
	yes_ "with it they do" until_ 20 works
	ufw reload > /dev/null
	yes_ "after ufw's reload too" until_ 20 works
	systemctl restart nftables
	yes_ "after nftables' restart too" until_ 70 works
	closed "with ufw and nftables"
	settled
	reboot_ ;;
2)
	echo "== the Pi starts with ufw"
	yes_ "ufw is on" until_ 30 sh -c "iptables -S INPUT | grep -q -- '-P INPUT DROP'"
	yes_ "the access point is up" until_ 60 ap_up 2g
	yes_ "a device joins" join c1 first-password
	yes_ "and has the internet" until_ 20 works
	services
	closed "after the start"
	settled
	iptables-save | grep -v '^#' | sed 's/\[[0-9:]*\]//' > $T/with
	yes_ "stop" ctl stop
	is "nothing of SegAP is left in ufw's chains" "$(iptables-save | grep -c SEGAP)" 0
	yes_ "ufw's rules are unchanged" iptables -S ufw-user-input
	is "routing is off again" "$(cat /proc/sys/net/ipv4/ip_forward)" 0 ;;
esac
end
