#!/bin/sh
# The Tailscale nodes: what segapd runs to set each one up from nothing (P3-SPEC.md).

# Lab: segap-lab (slot 7) in sgts-g1, sg7 198.18.7.1/30 <-> sg7p 198.18.7.2/30, state in /etc/segap/ts/g1
mkdir -p /var/run/segap/ts/g1
ip netns add sgts-g1
ip link add sg7 type veth peer name sg7p netns sgts-g1
echo 1 > /proc/sys/net/ipv6/conf/sg7/disable_ipv6
echo 2 > /proc/sys/net/ipv4/conf/sg7/rp_filter
ip addr add 198.18.7.1/30 dev sg7
ip link set dev sg7 up
ip -n sgts-g1 link set dev lo up
ip -n sgts-g1 addr add 198.18.7.2/30 dev sg7p
ip -n sgts-g1 link set dev sg7p up
ip -n sgts-g1 route add default via 198.18.7.1
ip -n sgts-g1 rule add pref 100 to 198.18.7.0/30 lookup main
ip -n sgts-g1 rule add pref 120 iif tailscale0 lookup main
ip netns exec sgts-g1 sysctl -w net.ipv4.ip_forward=1
cat > /var/run/segap/ts/g1/netns.nft <<'EOF'
#!/usr/sbin/nft -f
# SegAP: the Tailscale node of Lab (sgts-g1), written by segapd.
table inet segap_ts
delete table inet segap_ts

table inet segap_ts {
	chain forward {
		type filter hook forward priority filter; policy drop;
		iifname "tailscale0" oifname "sg7p" ip daddr 192.168.10.0/24 accept
		iifname "sg7p" oifname "tailscale0" ip saddr 192.168.10.0/24 ct state established,related accept
	}

	chain srcnat {
		type nat hook postrouting priority srcnat; policy accept;
		oifname "sg7p" ip daddr 192.168.10.0/24 masquerade
	}

	chain mangle_forward {
		type filter hook forward priority mangle; policy accept;
		oifname "tailscale0" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
		iifname "tailscale0" tcp flags & (syn | rst) == syn tcp option maxseg size set 1240
	}
}
EOF
ip netns exec sgts-g1 nft -f /var/run/segap/ts/g1/netns.nft
ip route replace default via 198.18.7.2 dev sg7 table 60007
cat > /var/run/segap/ts/g1/netready <<'EOF'
7
EOF
rm -rf /var/run/segap/ts/g1/etc
mkdir -p /var/run/segap/ts/g1/etc
mkdir -p /var/run/segap/ts/g1/state
[ -e /etc/ssl ] && cp -a /etc/ssl /var/run/segap/ts/g1/etc/ssl
[ -e /etc/hosts ] && cp -a /etc/hosts /var/run/segap/ts/g1/etc/hosts
[ -e /etc/passwd ] && cp -a /etc/passwd /var/run/segap/ts/g1/etc/passwd
[ -e /etc/group ] && cp -a /etc/group /var/run/segap/ts/g1/etc/group
cat > /var/run/segap/ts/g1/etc/resolv.conf <<'EOF'
# SegAP: the Tailscale node of Lab
nameserver 1.1.1.1
nameserver 8.8.8.8
EOF
ip netns exec sgts-g1 sh -c 'mount -o bind /etc/segap/ts/g1 /var/run/segap/ts/g1/state && mount -o bind /var/run/segap/ts/g1/etc /etc && export HOME=/var/run/segap/ts/g1 TS_LOGS_DIR=/var/run/segap/ts/g1 && exec /usr/sbin/tailscaled --tun=tailscale0 --statedir=/var/run/segap/ts/g1/state --socket=/var/run/segap/ts/g1.sock --port=0 --no-logs-no-support >>/var/run/segap/ts/g1/tailscaled.log 2>&1' &
