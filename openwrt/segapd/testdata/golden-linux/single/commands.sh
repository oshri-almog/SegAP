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
cat > /etc/NetworkManager/conf.d/90-segap-radio.conf <<'EOF'
# Written by SegAP: the Wi-Fi radios given to SegAP. SegAP runs them, NetworkManager leaves them alone.
# SegAP removes this file when it stops. Don't edit it.
# held: 02:00:00:00:00:01

[device-segap-radio]
match-device=interface-name:br-sg*,interface-name:segap-*,interface-name:sg*,mac:02:00:00:00:00:01
managed=0
EOF
nmcli general reload conf
ip link add name br-sg-g1 address 02:5e:5c:65:80:37 type bridge
echo 1 > /proc/sys/net/ipv6/conf/br-sg-g1/disable_ipv6
echo 0 > /proc/sys/net/ipv4/conf/br-sg-g1/send_redirects
ip addr replace 192.168.10.1/24 dev br-sg-g1
ip link set dev br-sg-g1 up
cat dnsmasq-dhcp.conf > /run/segap/dnsmasq-dhcp.conf
systemctl restart segap-dnsmasq@dhcp.service
cat dnsmasq-dns.conf > /run/segap/dnsmasq-dns.conf
systemctl restart segap-dnsmasq@dns.service
cat sgfw.nft > /run/segap/sgfw.nft
nft -f /run/segap/sgfw.nft
cat segap.nft > /run/segap/segap.nft
nft -f /run/segap/segap.nft
# note: /run/segap/ports.json
cat hostapd-2g.conf > /run/segap/wifi/hostapd-2g.conf
cat segap-2g.psk > /run/segap/wifi/segap-2g.psk
# note: /run/segap/wifi/segap-2g.deny
iw phy phy0 interface add segap-2g type __ap addr 06:5e:00:e2:96:15
echo 1 > /proc/sys/net/ipv6/conf/segap-2g/disable_ipv6
echo 8 > /proc/sys/net/ipv4/conf/segap-2g/arp_ignore
systemctl reset-failed segap-hostapd@2g.service
systemctl start --no-block segap-hostapd@2g.service
ip link set dev segap-2g master br-sg-g1
echo 0 > /sys/class/net/segap-2g/brport/hairpin_mode
echo 1 > /sys/class/net/segap-2g/brport/isolated
echo 1 > /proc/sys/net/ipv6/conf/segap-2g/disable_ipv6
ip link set dev segap-2g up
# note: /run/segap/ap-segap-2g.json
# note: /run/segap/started-segap-2g
ip link set dev segap-2g master br-sg-g1
echo 0 > /sys/class/net/segap-2g/brport/hairpin_mode
echo 1 > /sys/class/net/segap-2g/brport/isolated
echo 1 > /proc/sys/net/ipv6/conf/segap-2g/disable_ipv6
ip link set dev segap-2g up
ip rule add pref 891 to 192.168.10.0/24 lookup main
ip rule add pref 981 iif br-sg-g1 lookup main
# note: /run/segap/routes.json
# note: /run/segap/state.json
# note: /etc/segap/pending.json
