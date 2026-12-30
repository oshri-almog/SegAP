#!/bin/sh
# What segapd changes to apply this config on a device where SegAP is not set up yet, in this order.

# note: /etc/segap/config.prev.json
# note: /etc/segap/platform.prev.json
# note: /etc/segap/pending.json
# note: /etc/segap/config.json
rm -f /etc/segap/stopped
# note: /run/segap/dirty
# note: /run/segap/routes.json
# note: /run/segap/host.json
cat sgfw.nft > /run/segap/sgfw.nft
nft -f /run/segap/sgfw.nft
cat > /etc/NetworkManager/conf.d/90-segap-radio.conf <<'EOF'
# Written by SegAP: the Wi-Fi radios given to SegAP. SegAP runs them, NetworkManager leaves them alone.
# SegAP removes this file when it stops. Don't edit it.
# held: 02:00:00:00:00:11

[device-segap-radio]
match-device=interface-name:br-sg*,interface-name:segap-*,interface-name:sg*,mac:02:00:00:00:00:11
managed=0
EOF
nmcli general reload conf
echo 1 > /proc/sys/net/ipv4/ip_forward
ip link add name br-sg-g1 address 02:5e:5c:65:80:37 type bridge
echo 1 > /proc/sys/net/ipv6/conf/br-sg-g1/disable_ipv6
echo 0 > /proc/sys/net/ipv4/conf/br-sg-g1/send_redirects
ip addr replace 192.168.10.1/24 dev br-sg-g1
ip link set dev br-sg-g1 up
ip link add name br-sg-g2 address 02:5e:a8:57:01:9a type bridge
echo 1 > /proc/sys/net/ipv6/conf/br-sg-g2/disable_ipv6
echo 0 > /proc/sys/net/ipv4/conf/br-sg-g2/send_redirects
ip addr replace 192.168.20.1/24 dev br-sg-g2
ip link set dev br-sg-g2 up
ip link add name br-sg-g3 address 02:5e:6b:e8:5b:e5 type bridge
echo 1 > /proc/sys/net/ipv6/conf/br-sg-g3/disable_ipv6
echo 0 > /proc/sys/net/ipv4/conf/br-sg-g3/send_redirects
ip addr replace 192.168.30.1/24 dev br-sg-g3
ip link set dev br-sg-g3 up
cat dnsmasq-dhcp.conf > /run/segap/dnsmasq-dhcp.conf
systemctl restart segap-dnsmasq@dhcp.service
cat dnsmasq-dns.conf > /run/segap/dnsmasq-dns.conf
systemctl restart segap-dnsmasq@dns.service
cat sgfw.nft > /run/segap/sgfw.nft
nft -f /run/segap/sgfw.nft
cat segap.nft > /run/segap/segap.nft
nft -f /run/segap/segap.nft
ip -4 -batch - <<'EOF'
neigh replace 192.168.10.20 lladdr 02:00:00:00:01:01 nud permanent dev br-sg-g1
EOF
# note: /run/segap/ports.json
cat hostapd-5g.conf > /run/segap/wifi/hostapd-5g.conf
cat segap-5g.psk > /run/segap/wifi/segap-5g.psk
cat segap-5g.vlan > /run/segap/wifi/segap-5g.vlan
cat segap-5g.deny > /run/segap/wifi/segap-5g.deny
iw phy phy1 interface add segap-5g type __ap addr 06:5e:5f:a9:76:20
echo 1 > /proc/sys/net/ipv6/conf/segap-5g/disable_ipv6
echo 8 > /proc/sys/net/ipv4/conf/segap-5g/arp_ignore
nft -f - <<'EOF'
add table netdev sgap
destroy chain netdev sgap segap-5g-v2
add chain netdev sgap segap-5g-v2 { type filter hook egress device "segap-5g-v2" priority 0; policy accept; }
add rule netdev sgap segap-5g-v2 meta protocol 0x0001 drop
EOF
iw dev segap-5g set txpower limit 1400
systemctl reset-failed segap-hostapd@5g.service
systemctl start --no-block segap-hostapd@5g.service
ip link set dev segap-5g-v1 master br-sg-g1
echo 0 > /sys/class/net/segap-5g-v1/brport/hairpin_mode
echo 0 > /sys/class/net/segap-5g-v1/brport/isolated
echo 1 > /proc/sys/net/ipv6/conf/segap-5g-v1/disable_ipv6
ip link set dev segap-5g-v1 up
ip link set dev segap-5g-v2 master br-sg-g2
echo 0 > /sys/class/net/segap-5g-v2/brport/hairpin_mode
echo 1 > /sys/class/net/segap-5g-v2/brport/isolated
echo 1 > /proc/sys/net/ipv6/conf/segap-5g-v2/disable_ipv6
ip link set dev segap-5g-v2 up
ip link set dev segap-5g-v3 master br-sg-g3
echo 0 > /sys/class/net/segap-5g-v3/brport/hairpin_mode
echo 0 > /sys/class/net/segap-5g-v3/brport/isolated
echo 1 > /proc/sys/net/ipv6/conf/segap-5g-v3/disable_ipv6
ip link set dev segap-5g-v3 up
iw dev segap-5g set txpower limit 1400
# note: /run/segap/ap-segap-5g.json
# note: /run/segap/started-segap-5g
ip rule add pref 891 to 192.168.10.0/24 lookup main
ip rule add pref 892 to 192.168.20.0/24 lookup main
ip rule add pref 893 to 192.168.30.0/24 lookup main
ip rule add pref 981 iif br-sg-g1 lookup main
ip rule add pref 982 iif br-sg-g2 lookup main
ip rule add pref 983 iif br-sg-g3 lookup main
# note: /run/segap/routes.json
# note: /run/segap/state.json
# note: /etc/segap/pending.json
