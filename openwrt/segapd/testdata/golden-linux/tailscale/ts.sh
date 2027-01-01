#!/bin/sh
# The Tailscale nodes: what segapd runs to set each one up from nothing (P3-SPEC.md).

# Home: segap-home (slot 1) in sgts-g1, sg1 198.18.1.1/30 <-> sg1p 198.18.1.2/30, state in /var/lib/segap/ts/g1
mkdir -p /run/segap/ts/g1
ip netns add sgts-g1
ip link add sg1 type veth peer name sg1p netns sgts-g1
echo 1 > /proc/sys/net/ipv6/conf/sg1/disable_ipv6
echo 2 > /proc/sys/net/ipv4/conf/sg1/rp_filter
ip addr add 198.18.1.1/30 dev sg1
ip link set dev sg1 up
ip -n sgts-g1 link set dev lo up
ip -n sgts-g1 addr add 198.18.1.2/30 dev sg1p
ip -n sgts-g1 link set dev sg1p up
ip -n sgts-g1 route add default via 198.18.1.1
ip -n sgts-g1 rule add pref 100 to 198.18.1.0/30 lookup main
ip -n sgts-g1 rule add pref 120 iif tailscale0 lookup main
ip netns exec sgts-g1 sysctl -w net.ipv4.ip_forward=1
cat > /run/segap/ts/g1/netns.nft <<'EOF'
#!/usr/sbin/nft -f
# SegAP: the Tailscale node of Home (sgts-g1), written by segapd.
table inet segap_ts
delete table inet segap_ts

table inet segap_ts {
	chain forward {
		type filter hook forward priority filter; policy drop;
		iifname "sg1p" oifname "tailscale0" ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3 } drop
		iifname "sg1p" oifname "tailscale0" meta nfproto ipv4 accept
		iifname "tailscale0" oifname "sg1p" ct state established,related accept
	}

	chain srcnat {
		type nat hook postrouting priority srcnat; policy accept;
		oifname "tailscale0" masquerade
	}

	chain mangle_forward {
		type filter hook forward priority mangle; policy accept;
		oifname "tailscale0" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
		iifname "tailscale0" tcp flags & (syn | rst) == syn tcp option maxseg size set 1240
	}
}
EOF
ip netns exec sgts-g1 nft -f /run/segap/ts/g1/netns.nft
ip route replace default via 198.18.1.2 dev sg1 table 60001
cat > /run/segap/ts/g1/netready <<'EOF'
1
EOF
rm -rf /run/segap/ts/g1/etc
mkdir -p /run/segap/ts/g1/etc
[ -e /etc/ssl ] && cp -a /etc/ssl /run/segap/ts/g1/etc/ssl
[ -e /etc/hosts ] && cp -a /etc/hosts /run/segap/ts/g1/etc/hosts
[ -e /etc/passwd ] && cp -a /etc/passwd /run/segap/ts/g1/etc/passwd
[ -e /etc/group ] && cp -a /etc/group /run/segap/ts/g1/etc/group
cat > /run/segap/ts/g1/etc/resolv.conf <<'EOF'
# SegAP: the Tailscale node of Home
nameserver 1.1.1.1
EOF
ip netns exec sgts-g1 sh -c 'mount -o bind /run/segap/ts/g1/etc /etc && export HOME=/run/segap/ts/g1 TS_LOGS_DIR=/run/segap/ts/g1 TS_DEBUG_FIREWALL_MODE=nftables && exec /usr/sbin/tailscaled --tun=tailscale0 --statedir=/var/lib/segap/ts/g1 --socket=/run/segap/ts/g1.sock --port=0 --no-logs-no-support >>/run/segap/ts/g1/tailscaled.log 2>&1' &

# Things: segap-things (slot 3) in sgts-g3, sg3 198.18.3.1/30 <-> sg3p 198.18.3.2/30, state in /var/lib/segap/ts/g3
mkdir -p /run/segap/ts/g3
ip netns add sgts-g3
ip link add sg3 type veth peer name sg3p netns sgts-g3
echo 1 > /proc/sys/net/ipv6/conf/sg3/disable_ipv6
echo 2 > /proc/sys/net/ipv4/conf/sg3/rp_filter
ip addr add 198.18.3.1/30 dev sg3
ip link set dev sg3 up
ip -n sgts-g3 link set dev lo up
ip -n sgts-g3 addr add 198.18.3.2/30 dev sg3p
ip -n sgts-g3 link set dev sg3p up
ip -n sgts-g3 route add default via 198.18.3.1
ip -n sgts-g3 rule add pref 100 to 198.18.3.0/30 lookup main
ip -n sgts-g3 rule add pref 120 iif tailscale0 lookup main
ip netns exec sgts-g3 sysctl -w net.ipv4.ip_forward=1
cat > /run/segap/ts/g3/netns.nft <<'EOF'
#!/usr/sbin/nft -f
# SegAP: the Tailscale node of Things (sgts-g3), written by segapd.
table inet segap_ts
delete table inet segap_ts

table inet segap_ts {
	chain forward {
		type filter hook forward priority filter; policy drop;
		iifname "tailscale0" oifname "sg3p" ip daddr 192.168.30.0/24 accept
		iifname "sg3p" oifname "tailscale0" ip saddr 192.168.30.0/24 ct state established,related accept
	}

	chain srcnat {
		type nat hook postrouting priority srcnat; policy accept;
		oifname "sg3p" ip daddr 192.168.30.0/24 masquerade
	}

	chain mangle_forward {
		type filter hook forward priority mangle; policy accept;
		oifname "tailscale0" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
		iifname "tailscale0" tcp flags & (syn | rst) == syn tcp option maxseg size set 1240
	}
}
EOF
ip netns exec sgts-g3 nft -f /run/segap/ts/g3/netns.nft
ip route replace default via 198.18.3.2 dev sg3 table 60003
cat > /run/segap/ts/g3/netready <<'EOF'
3
EOF
rm -rf /run/segap/ts/g3/etc
mkdir -p /run/segap/ts/g3/etc
[ -e /etc/ssl ] && cp -a /etc/ssl /run/segap/ts/g3/etc/ssl
[ -e /etc/hosts ] && cp -a /etc/hosts /run/segap/ts/g3/etc/hosts
[ -e /etc/passwd ] && cp -a /etc/passwd /run/segap/ts/g3/etc/passwd
[ -e /etc/group ] && cp -a /etc/group /run/segap/ts/g3/etc/group
cat > /run/segap/ts/g3/etc/resolv.conf <<'EOF'
# SegAP: the Tailscale node of Things
nameserver 1.1.1.1
EOF
ip netns exec sgts-g3 sh -c 'mount -o bind /run/segap/ts/g3/etc /etc && export HOME=/run/segap/ts/g3 TS_LOGS_DIR=/run/segap/ts/g3 TS_DEBUG_FIREWALL_MODE=nftables && exec /usr/sbin/tailscaled --tun=tailscale0 --statedir=/var/lib/segap/ts/g3 --socket=/run/segap/ts/g3.sock --port=0 --no-logs-no-support >>/run/segap/ts/g3/tailscaled.log 2>&1' &
