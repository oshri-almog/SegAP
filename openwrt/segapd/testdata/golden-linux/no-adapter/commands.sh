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
ip rule add pref 891 to 192.168.10.0/24 lookup main
ip rule add pref 981 iif br-sg-g1 lookup main
# note: /run/segap/routes.json
# note removed: /run/segap/dirty
# note: /run/segap/state.json
# note: /etc/segap/pending.json
