#!/bin/bash
# Builds the lab at every start of the machine, before NetworkManager. The machine's own namespace is the "Raspberry Pi";
# everything around it is in network namespaces: see the picture in ../README.md.
set -eux
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
L=/run/lab
mkdir -p $L /etc/netns
# shellcheck source=radios.sh
. /lab/guest/radios.sh

for i in $(seq 100); do [ -e /sys/class/net/eth3 ] && break; sleep 0.05; done
modprobe mac80211_hwsim
modprobe -a nf_tables macvlan veth bridge

ns() { # <name> [DNS server]
	ip netns add "$1"
	ip -n "$1" link set lo up
	mkdir -p "/etc/netns/$1"
	echo "${2:+nameserver $2}" > "/etc/netns/$1/resolv.conf"
}
wire() { # <ns> <name> <ns> <name>: a cable between two hosts of the lab
	ip link add tmpa type veth peer name tmpb
	ip link set tmpa netns "$1"; ip -n "$1" link set tmpa name "$2"; ip -n "$1" link set "$2" up
	ip link set tmpb netns "$3"; ip -n "$3" link set tmpb name "$4"; ip -n "$3" link set "$4" up
}
router() { ip netns exec "$1" sysctl -qw net.ipv4.ip_forward=1; }

# The Pi's radios. Its own one has the lowest MAC: of several radios that are not on USB, SegAP takes the first for built-in.
own=$(radio_add $OWN_MAC)
[ "$(ls "/sys/class/ieee80211/$own/device/net")" = wlan0 ]
radio_add $AP1_MAC
radio_add $AP2_MAC

# "The internet": addresses for documentation.
ns inet
ip -n inet link add pub type dummy
ip -n inet addr add 198.51.100.10/32 dev pub
ip -n inet link set pub up
router inet

# The home: a router with a cable socket and a Wi-Fi, and a NAS.
ns home 127.0.0.1
ns nas 10.77.0.1
ip link set eth2 netns home
ip -n home link set eth2 name lan0
ip -n home link add br0 type bridge
ip -n home addr add 10.77.0.1/24 dev br0
ip -n home link set lan0 master br0 up
ip -n home link set br0 up
wire home nas0 nas eth0
ip -n home link set nas0 master br0
ip -n nas addr add 10.77.0.10/24 dev eth0
ip -n nas route add default via 10.77.0.1
wire home wan inet home
ip -n home addr add 203.0.113.2/30 dev wan
ip -n inet addr add 203.0.113.1/30 dev home
ip -n home route add default via 203.0.113.1
router home
ip netns exec home nft 'add table ip nat; add chain ip nat post { type nat hook postrouting priority 100; }; add rule ip nat post oifname wan masquerade'

# A second connection, for eth1. Its cable is out until a test asks for it ("host cable eth1 on").
ns lan2 127.0.0.1
ip link set eth3 netns lan2
ip -n lan2 link set eth3 name lan0
ip -n lan2 addr add 10.78.0.1/24 dev lan0
ip -n lan2 link set lan0 up
wire lan2 wan inet lan2
ip -n lan2 addr add 203.0.113.6/30 dev wan
ip -n inet addr add 203.0.113.5/30 dev lan2
ip -n lan2 route add default via 203.0.113.5
router lan2
ip netns exec lan2 nft 'add table ip nat; add chain ip nat post { type nat hook postrouting priority 100; }; add rule ip nat post oifname wan masquerade'

for h in home:10.77.0:br0 lan2:10.78.0:lan0; do
	IFS=: read -r n net dev <<< "$h"
	ip netns exec "$n" dnsmasq --conf-file=/dev/null --interface="$dev" --bind-interfaces --no-resolv --no-hosts \
		--dhcp-range="$net.100,$net.199,255.255.255.0,1h" --dhcp-authoritative --dhcp-leasefile="$L/$n.leases" \
		--address=/internet.test/198.51.100.10 --address=/nas.test/10.77.0.10 --pid-file="$L/$n-dnsmasq.pid" --log-facility="$L/$n-dnsmasq.log" --log-dhcp
done

# The home Wi-Fi. No country in its beacons: all radios here share one kernel, and so one country, which is the Pi's.
radio_to home $HOME_MAC
cat > $L/home-ap.conf <<END
interface=wlan0
bridge=br0
driver=nl80211
ssid=HomeNet
hw_mode=g
channel=1
wpa=2
wpa_key_mgmt=WPA-PSK
rsn_pairwise=CCMP
wpa_passphrase=home-password
END
ip netns exec home hostapd -B -f $L/home-ap.log -P $L/home-ap.pid $L/home-ap.conf

# Web servers that say who asked: a test sees from which address a request came.
for h in inet:198.51.100.10 nas:10.77.0.10 lan2:10.78.0.1; do
	IFS=: read -r n a <<< "$h"
	ip netns exec "$n" setsid python3 /lab/guest/web.py "$n" "$a" > "$L/$n-web.log" 2>&1 < /dev/null &
done

# Four devices.
for i in 1 2 3 4; do
	ns c$i
	radio_to c$i "02:00:00:00:0c:0$i"
done
usb_view again
echo THE LAB IS UP
