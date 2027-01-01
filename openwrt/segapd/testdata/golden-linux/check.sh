#!/bin/bash
# Gives every golden file to the program that will read it, and sends packets through the firewall. In a Debian 13
# container (never on a computer in use: it takes over the network of the place it runs in):
#
#   docker run --rm --cap-add NET_ADMIN --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
#     --sysctl net.ipv4.ip_forward=1 --sysctl net.ipv6.conf.all.disable_ipv6=0 --sysctl net.ipv6.conf.all.forwarding=1 -v "$PWD:/golden:ro" debian:trixie bash /golden/check.sh
#
#   1. nft: "nft -c -f" and a real load of every table, twice (the second replaces the first);
#   2. dnsmasq: "dnsmasq --test" of every config;
#   3. hostapd: every config, VLAN, block and password list, as far as that goes without a radio;
#   4. packets between network namespaces: who reaches what, with the real dnsmasq.
#
# Each part first proves with something broken (4: with the firewall taken away) that it would notice.
# Only parts 1 to 3: check.sh files (no SYS_ADMIN needed).
cd "$(dirname "$0")" || exit 2
[ "$(. /etc/os-release && echo "$ID$VERSION_ID")" = debian13 ] || { echo "run it in debian:trixie"; exit 2; }
if ! command -v hostapd >/dev/null || ! command -v nft >/dev/null || ! command -v dnsmasq >/dev/null || ! command -v socat >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  { apt-get update -qq && apt-get install -y -qq --no-install-recommends nftables dnsmasq-base hostapd iproute2 iputils-ping \
    busybox udhcpc socat; } >/tmp/apt.log 2>&1 || { cat /tmp/apt.log; exit 2; }
fi
W=$(mktemp -d)
trap 'kill $(jobs -p) 2>/dev/null' EXIT
bad=0 n=0
ok() { n=$((n + 1)); }
fail() { bad=$((bad + 1)); echo "FAIL: $*"; }
# noticed <what> <command...>: the command must fail, else the check proves nothing.
noticed() { local w=$1; shift; if "$@" >"$W/ctl" 2>&1; then fail "control: $w was not noticed"; else ok; echo "control: $w is noticed"; fi; }

# ---------------------------------------------------------------- 1. nft
clean() { nft delete table inet segap 2>/dev/null; nft delete table inet sgfw 2>/dev/null; true; }
printf 'table inet x {\n\tchain c {\n\t\tiifname "a" jump nowhere\n\t}\n}\n' >"$W/broken.nft"
noticed "a broken nft file" nft -c -f "$W/broken.nft"
for f in */segap.nft */sgfw.nft; do
  t=inet\ $(basename "$f" .nft)
  if nft -c -f "$f" && nft -f "$f" && nft -f "$f" && nft list table $t >/dev/null; then ok; else fail "nft: $f"; fi
  clean
done

# ---------------------------------------------------------------- 2. dnsmasq
printf 'port=0\ndhcp-range=nonsense\n' >"$W/broken.conf"
noticed "a broken dnsmasq file" dnsmasq --test -C "$W/broken.conf"
for f in */dnsmasq-*.conf; do
  if out=$(dnsmasq --test -C "$f" 2>&1); then ok; else fail "dnsmasq: $f: $out"; fi
done

# ---------------------------------------------------------------- 3. hostapd
# hostapd has no "only check". Without the interface it ends after it has read the config, the VLAN and the block list; the
# password list is read later, when the access point starts, and with driver=none it gets that far without a radio.
wifi=/run/segap/wifi
mkdir -p $wifi /run/segap/hostapd
lists() { rm -f $wifi/*; for l in "$1"/*.psk "$1"/*.vlan "$1"/*.deny; do [ -e "$l" ] && cp "$l" $wifi/; done; true; }
parses() { # the config is good when hostapd got as far as asking for the interface
  timeout 20 hostapd "$1" >"$W/hostapd.log" 2>&1
  ! grep -qE "errors? found in configuration file|Failed to set up interface with" "$W/hostapd.log" && grep -q "Could not read interface segap-.* flags: No such device" "$W/hostapd.log"
}
passwords() { # the access point comes up with the "none" driver: every line of the password list was read
  # Without a radio there is no country to set and no channel.
  sed 's/^driver=.*/driver=none/; /^\(country_code\|ieee80211\|hw_mode\|channel\|ht_\|vht_\)/d' "$1" >"$W/none.conf"
  timeout -s INT 3 hostapd "$W/none.conf" >"$W/none.log" 2>&1
  grep -q "AP-ENABLED" "$W/none.log" && ! grep -qE "Invalid|not readable|not found|Unrecognized" "$W/none.log"
}
echo "hostapd: $(hostapd -v 2>&1 | head -1)"
lists vlan
cp vlan/hostapd-5g.conf "$W/h.conf"
if parses "$W/h.conf" && passwords "$W/h.conf"; then ok; else fail "hostapd: the good file: $(cat "$W/hostapd.log" "$W/none.log")"; fi
(cat vlan/hostapd-5g.conf; echo "no_such_option=1") >"$W/h.conf"; noticed "an unknown hostapd option" parses "$W/h.conf"
sed 's/^country_code=.*/country_code=us/' vlan/hostapd-5g.conf >"$W/h.conf"; noticed "a wrong country" parses "$W/h.conf"
cp vlan/hostapd-5g.conf "$W/h.conf"
echo "x segap-5g-v9 br-sg-g9" >>$wifi/segap-5g.vlan; noticed "a broken VLAN list" parses "$W/h.conf"; lists vlan
echo "vlanid=4 00:00:00:00:00:00 short" >>$wifi/segap-5g.psk; noticed "a bad line in the password list" passwords "$W/h.conf"
for f in */hostapd-*.conf; do
  lists "$(dirname "$f")"
  if parses "$f"; then ok; else fail "hostapd: $f: $(cat "$W/hostapd.log")"; fi
  if passwords "$f"; then ok; else fail "hostapd passwords: $f: $(cat "$W/none.log")"; fi
done
echo "files: $n checks, $bad failed"
[ "$1" = files ] && { [ $bad = 0 ]; exit; }

# ---------------------------------------------------------------- 4. packets
# This namespace is the Raspberry Pi, with the bridges and names of the case "vlan". Beside it: a device on each network,
# the home network (with "the internet", 9.9.9.9, behind it), and something behind a VPN of the Pi's.
[ "$(cat /proc/sys/net/ipv4/ip_forward)" = 1 ] || echo 1 >/proc/sys/net/ipv4/ip_forward || exit 2
in_ns() { local s=$1; shift; ip netns exec "$s" "$@"; }
join() { # <namespace> <the Pi's interface>
  ip netns add "$1" && ip link add "$2" type veth peer name eth0 netns "$1" && ip link set "$2" up &&
    ip -n "$1" link set lo up && ip -n "$1" link set eth0 up || { echo "can't make namespaces"; exit 2; }
}
for i in 1 2 3; do
  ip link add "br-sg-g$i" type bridge && ip addr add "192.168.${i}0.1/24" dev "br-sg-g$i" && ip link set "br-sg-g$i" up
  join "c$i" "segap-5g-v$i"
  ip link set "segap-5g-v$i" master "br-sg-g$i"
done
join home wlan0; join vpn wg0
ip addr add 192.168.1.50/24 dev wlan0; ip addr add 10.99.0.1/24 dev wg0
ip -n home addr add 192.168.1.1/24 dev eth0; ip -n home addr add 192.168.1.53/24 dev eth0; ip -n home addr add 9.9.9.9/32 dev lo
ip -n vpn addr add 10.99.0.2/24 dev eth0; ip -n vpn route add default via 10.99.0.1
# The home network knows the way to SegAP's networks and the VPN, as an attacker there could: only the firewall is in the way.
ip -n home route add 192.168.0.0/16 via 192.168.1.50; ip -n home route add 10.99.0.0/24 via 192.168.1.50
ip route replace default via 192.168.1.1 dev wlan0
ip -n c1 addr add 192.168.10.20/24 dev eth0; ip -n c1 link set eth0 address 02:00:00:00:01:01; ip -n c1 route add default via 192.168.10.1

serve() { local ns=$1; shift; for p in "$@"; do in_ns "$ns" socat "TCP-LISTEN:$p,fork,reuseaddr" 'SYSTEM:echo from $SOCAT_PEERADDR' 2>/dev/null & done; }
serve home 80 53; serve vpn 80; serve c1 80 631; serve c3 80; serve c2 80
for p in 22 8443 9999; do socat "TCP-LISTEN:$p,fork,reuseaddr" SYSTEM:'echo the Pi' & done
# The home network's DNS, and beside SegAP's another program on port 53 of every address of the Pi (a Pi-hole).
in_ns home dnsmasq -k -C /dev/null --no-resolv --no-hosts --pid-file= --bind-interfaces --listen-address=192.168.1.1 --port=5353 --address=/name.test/192.0.2.1 &
sed "s|^resolv-file=.*|no-resolv\nserver=192.168.1.1#5353|" vlan/dnsmasq-dns.conf >"$W/dns.conf"
dnsmasq -k -C "$W/dns.conf" &
dnsmasq -k -C /dev/null --no-resolv --no-hosts --pid-file= --port=53 --address=/name.test/192.0.2.99 &
dnsmasq -k -C vlan/dnsmasq-dhcp.conf &
sleep 1

load() { # the case's tables, and as segapd does the leases in the anti-spoof sets
  nft -f "$1/segap.nft" && nft -f "$1/sgfw.nft" || fail "load $1"
  local ip mac set
  while read -r _ mac ip _; do
    set=ok_g$(echo "$ip" | cut -d. -f3 | cut -c1)
    grep -q "set $set " "$1/segap.nft" || continue # the case doesn't have this network
    nft add element inet segap "$set" "{ $mac . $ip }" || fail "lease $mac $ip"
  done < <(cat /run/segap/dhcp.leases; echo "0 02:00:00:00:01:01 192.168.10.20 c1")
}
# reach <namespace> <address> <port>: a TCP connection opens and data comes back.
reach() { [ -n "$(in_ns "$1" timeout 3 socat -T2 - "TCP:$2:$3,connect-timeout=2" 2>/dev/null </dev/null)" ]; }
pings() { in_ns "$1" ping -c1 -W1 -q "$2" >/dev/null 2>&1; }
yes_() { if "$@"; then ok; else fail "$want: closed, should be open: $*"; fi; }
no_() { if "$@"; then fail "$want: open, should be closed: $*"; else ok; fi; }
asks() { in_ns "$1" timeout 5 busybox nslookup -type=a name.test "$2" 2>/dev/null | grep -o "192\.0\.2\.[0-9]*" | head -1; }

echo "--- DHCP"
: >/run/segap/dhcp.leases
cat >"$W/dhcp.sh" <<'END'
#!/bin/sh
[ "$1" = bound ] && { ip addr add "$ip/$mask" dev "$interface"; ip route add default via "$router"; echo "$ip $router $dns"; }
exit 0
END
chmod +x "$W/dhcp.sh"
nft -f vlan/segap.nft; nft -f vlan/sgfw.nft
for i in 2 3; do in_ns "c$i" udhcpc -i eth0 -n -q -f -t 5 -T 1 -s "$W/dhcp.sh" 2>/dev/null | tee "$W/dhcp$i"; done
want=DHCP
grep -q "^192.168.20.1[0-9][0-9] 192.168.20.1 1.1.1.1 8.8.8.8$" "$W/dhcp2" && ok || fail "DHCP on g2: $(cat "$W/dhcp2")"
grep -q "^192.168.30.1[0-9][0-9] 192.168.30.1 192.168.30.1$" "$W/dhcp3" && ok || fail "DHCP on g3: $(cat "$W/dhcp3")"
c3=$(cut -d' ' -f1 "$W/dhcp3")

# What must be closed in the case "vlan": <from> <address> <port>.
closed="c2 192.168.1.1 80
c2 192.168.10.20 80
c3 192.168.10.20 80
c3 9.9.9.9 80
c1 192.168.1.50 8443
c1 192.168.10.1 22
home 192.168.10.20 80
home 10.99.0.2 80"
# (guest to the home network; guest to another network; g1 may reach g3, not the reverse; a network without internet; the
# Pi's web page and SSH also with the home network open; from outside into a network; from home into the Pi's VPN)
for a in 192.168.20.1 192.168.10.1 192.168.1.50 10.99.0.1; do for p in 8443 22 9999; do closed="$closed
c2 $a $p"; done; done

# SegAP's DNS says nothing by itself: here an open connection is enough.
reach_dns() { in_ns "$1" timeout 3 bash -c "exec 3<>/dev/tcp/$2/$3" 2>/dev/null; }

echo "--- the case vlan"
want=vlan
load vlan
while read -r c; do no_ reach $c </dev/null; done <<<"$closed"
no_ pings c2 192.168.1.50
no_ reach_dns c2 192.168.20.1 10053
yes_ reach c1 192.168.1.1 80; yes_ reach c1 9.9.9.9 80; yes_ reach c2 9.9.9.9 80; yes_ reach c1 "$c3" 80
yes_ reach home 192.168.1.50 8443; yes_ reach home 192.168.1.50 22
yes_ pings c2 192.168.20.1
[ "$(in_ns c2 socat -T2 - TCP:9.9.9.9:80 </dev/null)" = "from 192.168.1.50" ] && ok || fail "no masquerade"
for i in 1 2 3; do
  [ "$(asks c$i 192.168.${i}0.1)" = 192.0.2.1 ] && ok || fail "DNS of g$i is not SegAP's: '$(asks c$i 192.168.${i}0.1)'"
done
[ "$(asks home 192.168.1.50)" = 192.0.2.99 ] && ok || fail "the Pi's own DNS for the home network changed"

echo "--- IPv6 that the Pi routes for others"
if [ "$(cat /proc/sys/net/ipv6/conf/all/forwarding)" = 1 ]; then
  ip addr add fd00:1::1/64 dev wlan0 nodad; ip addr add fd00:2::1/64 dev wg0 nodad
  ip -n home addr add fd00:1::2/64 dev eth0 nodad; ip -n vpn addr add fd00:2::2/64 dev eth0 nodad
  ip -n home route add fd00:2::/64 via fd00:1::1; ip -n vpn route add fd00:1::/64 via fd00:2::1
  yes_ pings home fd00:2::2; no_ pings home 10.99.0.2
else
  echo "not checked: IPv6 routing is off here"
fi

echo "--- a false address"
ip -n c2 addr add 192.168.20.77/24 dev eth0
no_ in_ns c2 ping -c1 -W1 -q -I 192.168.20.77 9.9.9.9 >/dev/null
ip -n c2 addr del 192.168.20.77/24 dev eth0

echo "--- a packet the NAT can't handle"
# A wrong checksum makes it "invalid" to the kernel, and that is never masqueraded: it must not leave at all.
in_ns home nft -f - <<'END'
table ip seen {
	chain in { type filter hook prerouting priority 0; ip saddr 192.168.20.0/24 counter; }
}
END
leaks() {
  in_ns home nft reset counters table ip seen >/dev/null 2>&1; in_ns home nft reset rules table ip seen >/dev/null 2>&1
  printf '\x30\x39\x00\x50\x00\x00\x00\x01\x00\x00\x00\x01\x50\x10\x20\x00\x12\x34\x00\x00' | in_ns c2 socat -u - IP4-SENDTO:9.9.9.9:6
  sleep 0.3
  ! in_ns home nft list table ip seen | grep -q "counter packets 0 "
}
no_ leaks

echo "--- behind a firewall that drops everything but SegAP's mark"
want=mark
nft -f - <<'END'
table inet other {
	chain forward { type filter hook forward priority filter; policy drop; meta mark & 0x01000000 != 0 accept; }
	chain input { type filter hook input priority filter; policy accept; iifname "br-sg*" meta mark & 0x01000000 == 0 drop; }
}
END
yes_ reach c1 9.9.9.9 80; yes_ reach c1 "$c3" 80
[ "$(asks c2 192.168.20.1)" = 192.0.2.1 ] && ok || fail "mark: no DNS"
nft delete table inet other

echo "--- the case access-policy"
want=policy
load access-policy
no_ reach c2 192.168.10.20 631            # the client's set is empty
nft add element inet sgfw segap_acl_c1 '{ 192.168.10.20 }'
yes_ reach c2 192.168.10.20 631; no_ reach c2 192.168.10.20 80
yes_ reach c1 192.168.10.1 9999           # allowed to the Pi itself ...
no_ reach c1 192.168.10.1 8443; no_ reach c1 192.168.1.50 22 # ... but never its web page and SSH
# ... not even where the user's own rules lead another port to it.
nft 'table ip other { chain p { type nat hook prerouting priority dstnat; tcp dport 8444 redirect to :8443; }; }'
yes_ reach home 192.168.1.50 8444; no_ reach c1 192.168.10.1 8444
nft delete table ip other
[ -z "$(asks c2 192.168.20.1)" ] && ok || fail "the policy's DNS rule is not in force"
yes_ pings home "$c3"; no_ reach home "$c3" 80
yes_ reach c2 9.9.9.9 80; no_ reach c2 192.168.1.1 80

echo "--- the case home-closed"
want=home-closed
load home-closed
no_ reach c1 192.168.1.1 80; yes_ reach c1 192.168.1.53 53; no_ reach c1 192.168.1.53 80; yes_ reach c1 9.9.9.9 80
want=home-open
load home-open
yes_ reach c2 192.168.1.1 80; no_ reach c2 192.168.1.50 8443

echo "--- control: without the firewall every path is open"
want=control
load vlan
nft delete table inet sgfw
while read -r c; do yes_ reach $c </dev/null; done <<<"$closed"
yes_ pings c2 192.168.1.50; yes_ reach_dns c2 192.168.20.1 10053; yes_ leaks
[ "$(asks c2 192.168.20.1)" = 192.0.2.99 ] && ok || fail "control: port 53 did not go to the other DNS"

echo "all: $n checks, $bad failed"
[ $bad = 0 ]
