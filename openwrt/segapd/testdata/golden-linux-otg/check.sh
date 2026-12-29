#!/bin/bash
# Gives the firewall of the USB port's cases to the real nft and sends packets through it, together with the port's own
# table (internal/linux/usbport/testdata/guard-*.nft). In a Debian 13 container, from openwrt/segapd (never on a computer
# in use: it takes over the network of the place it runs in):
#
#   docker run --rm --cap-add NET_ADMIN --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
#     --sysctl net.ipv4.ip_forward=1 --sysctl net.ipv6.conf.all.disable_ipv6=0 --sysctl net.ipv6.conf.all.forwarding=1 \
#     -v "$PWD:/src:ro" debian:trixie bash /src/testdata/golden-linux-otg/check.sh
#
# The namespace is the board with the networks of the case "vlan", the computer "pc" on the cable, and the home network
# with "the internet", 9.9.9.9, behind it. At the end the same without the firewalls shows that every path is there.
cd "$(dirname "$0")" || exit 2
[ "$(. /etc/os-release && echo "$ID$VERSION_ID")" = debian13 ] || { echo "run it in debian:trixie"; exit 2; }
if ! command -v nft >/dev/null || ! command -v socat >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  { apt-get update -qq && apt-get install -y -qq --no-install-recommends nftables iproute2 iputils-ping socat; } >/tmp/apt.log 2>&1 ||
    { cat /tmp/apt.log; exit 2; }
fi
trap 'kill $(jobs -p) 2>/dev/null' EXIT
guard=../../internal/linux/usbport/testdata
bad=0 n=0 want=
ok() { n=$((n + 1)); }
fail() { bad=$((bad + 1)); echo "FAIL: $*"; }
clean() { nft flush ruleset; }

echo "--- nft reads every case"
for f in */sgfw.nft; do
  if nft -c -f "$f" && nft -f "$f" && nft -f "$f" && nft list table inet sgfw >/dev/null; then ok; else fail "nft: $f"; fi
  clean
done

in_ns() { local s=$1; shift; ip netns exec "$s" "$@"; }
join() { # <namespace> <the board's interface>
  ip netns add "$1" && ip link add "$2" type veth peer name eth0 netns "$1" && ip link set "$2" up &&
    ip -n "$1" link set lo up && ip -n "$1" link set eth0 up || { echo "can't make namespaces"; exit 2; }
}
for i in 1 2 3; do
  ip link add "br-sg-g$i" type bridge && ip addr add "192.168.${i}0.1/24" dev "br-sg-g$i" && ip link set "br-sg-g$i" up
  join "c$i" "segap-5g-v$i"
  ip link set "segap-5g-v$i" master "br-sg-g$i"
  ip -n "c$i" addr add "192.168.${i}0.20/24" dev eth0; ip -n "c$i" route add default via "192.168.${i}0.1"
done
join home wlan0; join vpn wg0; join pc usbotg0
ip addr add 192.168.1.50/24 dev wlan0; ip addr add 10.99.0.1/24 dev wg0; ip addr add 192.168.198.1/24 dev usbotg0
ip route replace default via 192.168.1.1 dev wlan0
ip -n home addr add 192.168.1.1/24 dev eth0; ip -n home addr add 9.9.9.9/32 dev lo
ip -n vpn addr add 10.99.0.2/24 dev eth0; ip -n vpn route add default via 10.99.0.1
# The home network knows the ways behind the board, as an attacker there could: only the firewall is in the way.
ip -n home route add 192.168.0.0/16 via 192.168.1.50; ip -n home route add 10.0.0.0/8 via 192.168.1.50
ip -n pc addr add 192.168.198.120/24 dev eth0; ip -n pc route add default via 192.168.198.1
ip addr add fd00:1::1/64 dev wlan0 nodad; ip addr add fd00:198::1/64 dev usbotg0 nodad
ip -n home addr add fd00:1::2/64 dev eth0 nodad; ip -n pc addr add fd00:198::2/64 dev eth0 nodad
ip -n home route add fd00:198::/64 via fd00:1::1; ip -n pc route add fd00:1::/64 via fd00:198::1

serve() { local ns=$1; shift; for p in "$@"; do in_ns "$ns" socat "TCP-LISTEN:$p,fork,reuseaddr" 'SYSTEM:echo from $SOCAT_PEERADDR' 2>/dev/null & done; }
for ns in home vpn pc c1 c2 c3; do serve $ns 80; done
for ns in pc c3; do in_ns $ns socat TCP-LISTEN:81,fork,reuseaddr EXEC:cat 2>/dev/null & done # says everything again
in_ns pc socat -u UDP-RECV:5000 OPEN:/tmp/udp,creat,append &
for p in 22 8443 9999 10054 53; do socat "TCP-LISTEN:$p,fork,reuseaddr" "SYSTEM:echo port $p" & done
sleep 1
reach() { [ -n "$(in_ns "$1" timeout 3 socat -T2 - "TCP:$2:$3,connect-timeout=2" 2>/dev/null </dev/null)" ]; }
pings() { in_ns "$1" ping -c1 -W1 -q "$2" >/dev/null 2>&1; }
yes_() { if "$@"; then ok; else fail "$want: closed, should be open: $*"; fi; }
no_() { if "$@"; then fail "$want: open, should be closed: $*"; else ok; fi; }
says() { [ "$(in_ns pc timeout 3 socat -T2 - "TCP:$1:$2,connect-timeout=2" 2>/dev/null </dev/null)" = "$3" ]; }
load() { want="$1 $2"; clean; nft -f "$1/sgfw.nft" && nft -f "$guard/guard-$2.nft" || fail "load $want"; }
role() { nft -f "$guard/guard-$1.nft" || fail "load guard $1"; } # as the port does it: the rest stays
arrives() { : >/tmp/udp; echo x | in_ns "$1" socat -u - "UDP:$2:5000"; sleep 0.5; [ -s /tmp/udp ]; }
refused() { # a datagram to a closed port: the other side's ICMP error comes back
  (sleep 0.5; echo x; sleep 0.5; echo x; sleep 0.5) | in_ns "$1" socat - "UDP:$2:5001" 2>&1 >/dev/null | grep -q refused
}
held() { # <namespace> <address> <command>: a connection that is open goes on after the command
  (echo one; sleep 2; echo two; sleep 1) | in_ns "$1" socat -t1 - "TCP:$2:81" >/tmp/held 2>/dev/null &
  local job=$!; sleep 1; "${@:3}"; wait $job
  grep -q one /tmp/held || fail "$want: no connection to begin with: $*"
  grep -q two /tmp/held
}

# Nobody but the board itself starts a connection to the computer on the cable, and it never gets behind the board's VPN
# or to another of the board's own addresses.
never="c1 192.168.198.120 80
c2 192.168.198.120 80
c3 192.168.198.120 80
home 192.168.198.120 80
vpn 192.168.198.120 80
pc 10.99.0.2 80
pc 192.168.1.50 22
pc 192.168.1.50 8443
pc 192.168.10.1 22
pc 192.168.198.1 9999
pc 192.168.198.1 10054"
# It gets an answer to a ping from the board's address on the cable, and from no other that the board has.
others="192.168.1.50 10.99.0.1 192.168.10.1 192.168.30.1"
quiet() { for a in $others; do no_ pings pc $a; done; }
closed() { while read -r c; do no_ reach $c </dev/null; done <<<"$never"; quiet; }

load otg-lan lan
closed
yes_ reach pc 9.9.9.9 80; yes_ reach pc 192.168.1.1 80; yes_ reach pc 192.168.30.20 80
no_ reach pc 192.168.10.20 80; no_ reach pc 192.168.20.20 80
yes_ says 9.9.9.9 80 "from 192.168.1.50"       # with the board's own address
yes_ says 192.168.30.20 80 "from 192.168.198.120"
yes_ reach pc 192.168.198.1 22; yes_ reach pc 192.168.198.1 8443; yes_ pings pc 192.168.198.1
yes_ says 192.168.198.1 53 "port 10054"        # its own name service
no_ pings pc fd00:1::2; no_ pings home fd00:198::2
yes_ reach c1 9.9.9.9 80; yes_ reach c1 192.168.30.20 80; no_ reach c3 192.168.10.20 80 # the networks as before
ip -n pc addr add 192.168.77.7/24 dev eth0
no_ in_ns pc ping -c1 -W1 -q -I 192.168.77.7 9.9.9.9 >/dev/null # an address the masquerade doesn't know
ip -n pc addr del 192.168.77.7/24 dev eth0
ll=$(ip -6 -o addr show dev usbotg0 scope link | awk '{ sub("/.*", "", $4); print $4 }')
yes_ pings pc "$ll%eth0"; yes_ pings pc "ff02::1%eth0"; no_ pings pc fd00:198::1
yes_ held pc 192.168.30.20 role lan
no_ held pc 192.168.30.20 role wan             # what it had open into a network ends with the change to WAN
load otg-lan lan
new_wan() { role wan; nft -f otg-wan/sgfw.nft; }
no_ held pc 192.168.30.20 new_wan

echo "--- from WAN to LAN, and segapd has no new plan yet: to the old table the port is still a way to the internet"
load otg-wan wan; want="lan, old table of wan"
yes_ held c1 192.168.198.120 role wan
no_ held c1 192.168.198.120 role lan-no-daemon
closed
for c in c1 c2 c3; do no_ arrives $c 192.168.198.120; done
no_ reach pc 9.9.9.9 80; no_ reach pc 192.168.30.20 80
yes_ reach pc 192.168.198.1 22; yes_ pings pc 192.168.198.1; yes_ reach c1 9.9.9.9 80

load otg-lan-home-closed lan-closed
closed
yes_ reach pc 9.9.9.9 80; no_ reach pc 192.168.1.1 80; no_ reach pc 192.168.30.20 80
no_ reach pc 192.168.198.1 22; no_ reach pc 192.168.198.1 8443; yes_ says 192.168.198.1 53 "port 10054"

load otg-lan-no-internet lan
closed
no_ reach pc 9.9.9.9 80; yes_ reach pc 192.168.1.1 80; yes_ reach pc 192.168.10.20 80; no_ reach pc 192.168.20.20 80

load otg-lan-no-networks lan
closed
yes_ reach pc 9.9.9.9 80; yes_ reach pc 192.168.1.1 80

echo "--- behind a firewall that drops everything but SegAP's mark"
load otg-lan lan; want=mark
nft -f - <<'END'
table inet other {
	chain forward { type filter hook forward priority filter; policy drop; meta mark & 0x01000000 != 0 accept; }
	chain input { type filter hook input priority filter; policy accept; iifname "usbotg0" meta mark & 0x01000000 == 0 drop; }
}
END
yes_ reach pc 9.9.9.9 80; yes_ reach pc 192.168.30.20 80; yes_ reach pc 192.168.198.1 22; yes_ says 192.168.198.1 53 "port 10054"

echo "--- the port changes its role and segapd is dead: the old table must not lock anybody out"
load otg-lan off; want="off, old table"
ip -4 addr flush dev usbotg0; ip addr add 10.55.0.1/28 dev usbotg0
ip -n pc -4 addr flush dev eth0; ip -n pc addr add 10.55.0.2/28 dev eth0; ip -n pc route add default via 10.55.0.1
yes_ reach pc 10.55.0.1 22; no_ reach pc 10.55.0.1 8443; no_ reach pc 9.9.9.9 80; no_ reach pc 192.168.30.20 80
load otg-lan wan; want="wan, old table"
ip -4 addr flush dev usbotg0; ip addr add 10.48.1.2/24 dev usbotg0
ip -n pc -4 addr flush dev eth0; ip -n pc addr add 10.48.1.1/24 dev eth0; ip -n pc route add default via 10.48.1.2
yes_ reach pc 10.48.1.2 22; no_ reach pc 192.168.30.20 80

load otg-off off
no_ reach pc 9.9.9.9 80; no_ reach pc 192.168.30.20 80; no_ reach c1 10.48.1.1 80; no_ reach home 10.48.1.1 80

echo "--- WAN: the computer is the way to the internet"
load otg-wan wan
ip -n pc addr add 9.9.9.8/32 dev lo; ip route add 9.9.9.8 via 10.48.1.1
yes_ reach c1 9.9.9.8 80; yes_ reach c1 10.48.1.1 80
no_ reach c2 10.48.1.1 80; no_ reach c3 9.9.9.8 80   # g2 may not reach a home network, g3 has no internet
no_ reach pc 192.168.10.20 80; no_ reach pc 192.168.30.20 80; no_ reach pc 192.168.1.1 80
yes_ reach pc 10.48.1.2 22; yes_ pings pc 10.48.1.2; quiet
yes_ arrives c1 10.48.1.1; yes_ pings c1 9.9.9.8; yes_ refused c1 10.48.1.1; yes_ held c1 10.48.1.1 role wan
[ "$(in_ns c1 socat -T2 - TCP:9.9.9.8:80 </dev/null)" = "from 10.48.1.2" ] && ok || fail "wan: no masquerade"

echo "--- control: without the firewalls every path is open"
clean; want=control
ip -4 addr flush dev usbotg0; ip addr add 192.168.198.1/24 dev usbotg0
ip -n pc -4 addr flush dev eth0; ip -n pc addr add 192.168.198.120/24 dev eth0; ip -n pc route add default via 192.168.198.1
while read -r c; do yes_ reach $c </dev/null; done <<<"$never"
yes_ reach pc 192.168.10.20 80; yes_ reach pc 192.168.20.20 80; yes_ pings pc fd00:1::2
yes_ says 192.168.198.1 53 "port 53"
for a in $others fd00:198::1; do yes_ pings pc $a; done
yes_ arrives c1 192.168.198.120; yes_ held pc 192.168.30.20 true

echo "all: $n checks, $bad failed"
[ $bad = 0 ]
