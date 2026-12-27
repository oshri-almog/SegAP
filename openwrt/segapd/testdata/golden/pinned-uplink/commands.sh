#!/bin/sh
# What segapd runs to apply this config on a router where SegAP is not set up yet.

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
ip link add name br-sg-g4 address 02:5e:33:15:ca:62 type bridge
echo 1 > /proc/sys/net/ipv6/conf/br-sg-g4/disable_ipv6
echo 0 > /proc/sys/net/ipv4/conf/br-sg-g4/send_redirects
ip addr replace 192.168.40.1/24 dev br-sg-g4
ip link set dev br-sg-g4 up
ip link add name br-sg-g5 address 02:5e:17:e6:55:97 type bridge
echo 1 > /proc/sys/net/ipv6/conf/br-sg-g5/disable_ipv6
echo 0 > /proc/sys/net/ipv4/conf/br-sg-g5/send_redirects
ip addr replace 192.168.50.1/24 dev br-sg-g5
ip link set dev br-sg-g5 up
ip link add name br-sg-g6 address 02:5e:e3:68:1a:74 type bridge
echo 1 > /proc/sys/net/ipv6/conf/br-sg-g6/disable_ipv6
echo 0 > /proc/sys/net/ipv4/conf/br-sg-g6/send_redirects
ip addr replace 192.168.60.1/24 dev br-sg-g6
ip link set dev br-sg-g6 up
cat > /tmp/dnsmasq.d/segap.conf <<'EOF'
# SegAP networks: written by segapd, do not edit.

# Wired (192.168.10.0/24)
dhcp-range=set:sg-g1,192.168.10.100,192.168.10.200,255.255.255.0,12h
dhcp-option=tag:sg-g1,3,192.168.10.1
dhcp-option=tag:sg-g1,6,1.1.1.1,8.8.8.8

# Auto (192.168.20.0/24)
dhcp-range=set:sg-g2,192.168.20.100,192.168.20.200,255.255.255.0,12h
dhcp-option=tag:sg-g2,3,192.168.20.1
dhcp-option=tag:sg-g2,6,1.1.1.1,8.8.8.8

# Board only (192.168.30.0/24)
dhcp-range=set:sg-g3,192.168.30.100,192.168.30.200,255.255.255.0,12h
dhcp-option=tag:sg-g3,3,192.168.30.1
dhcp-option=tag:sg-g3,6,1.1.1.1,8.8.8.8

# Repeater (192.168.40.0/24)
dhcp-range=set:sg-g4,192.168.40.100,192.168.40.200,255.255.255.0,12h
dhcp-option=tag:sg-g4,3,192.168.40.1
dhcp-option=tag:sg-g4,6,1.1.1.1,8.8.8.8

# Modem (192.168.50.0/24)
dhcp-range=set:sg-g5,192.168.50.100,192.168.50.200,255.255.255.0,12h
dhcp-option=tag:sg-g5,3,192.168.50.1
dhcp-option=tag:sg-g5,6,1.1.1.1,8.8.8.8

# Default (192.168.60.0/24)
dhcp-range=set:sg-g6,192.168.60.100,192.168.60.200,255.255.255.0,12h
dhcp-option=tag:sg-g6,3,192.168.60.1
dhcp-option=tag:sg-g6,6,1.1.1.1,8.8.8.8
EOF
/etc/init.d/dnsmasq restart
uci -t /tmp/segap/.uci batch <<'EOF'
set firewall.segap_z_g1=zone
set firewall.segap_z_g1.name='sg_g1'
add_list firewall.segap_z_g1.device='br-sg-g1'
set firewall.segap_z_g1.input='REJECT'
set firewall.segap_z_g1.output='ACCEPT'
set firewall.segap_z_g1.forward='REJECT'
set firewall.segap_r_g1_dhcp=rule
set firewall.segap_r_g1_dhcp.name='SegAP g1 DHCP'
set firewall.segap_r_g1_dhcp.src='sg_g1'
set firewall.segap_r_g1_dhcp.family='ipv4'
set firewall.segap_r_g1_dhcp.proto='udp'
set firewall.segap_r_g1_dhcp.dest_port='67'
set firewall.segap_r_g1_dhcp.target='ACCEPT'
set firewall.segap_r_g1_dns=rule
set firewall.segap_r_g1_dns.name='SegAP g1 DNS'
set firewall.segap_r_g1_dns.src='sg_g1'
set firewall.segap_r_g1_dns.family='ipv4'
add_list firewall.segap_r_g1_dns.proto='tcp'
add_list firewall.segap_r_g1_dns.proto='udp'
set firewall.segap_r_g1_dns.dest_ip='192.168.10.1'
set firewall.segap_r_g1_dns.dest_port='53'
set firewall.segap_r_g1_dns.target='ACCEPT'
set firewall.segap_r_g1_ping=rule
set firewall.segap_r_g1_ping.name='SegAP g1 ping'
set firewall.segap_r_g1_ping.src='sg_g1'
set firewall.segap_r_g1_ping.family='ipv4'
set firewall.segap_r_g1_ping.proto='icmp'
add_list firewall.segap_r_g1_ping.icmp_type='echo-request'
set firewall.segap_r_g1_ping.dest_ip='192.168.10.1'
set firewall.segap_r_g1_ping.target='ACCEPT'
set firewall.segap_f_g1_wan=forwarding
set firewall.segap_f_g1_wan.src='sg_g1'
set firewall.segap_f_g1_wan.dest='wan'
set firewall.segap_z_g2=zone
set firewall.segap_z_g2.name='sg_g2'
add_list firewall.segap_z_g2.device='br-sg-g2'
set firewall.segap_z_g2.input='REJECT'
set firewall.segap_z_g2.output='ACCEPT'
set firewall.segap_z_g2.forward='REJECT'
set firewall.segap_r_g2_dhcp=rule
set firewall.segap_r_g2_dhcp.name='SegAP g2 DHCP'
set firewall.segap_r_g2_dhcp.src='sg_g2'
set firewall.segap_r_g2_dhcp.family='ipv4'
set firewall.segap_r_g2_dhcp.proto='udp'
set firewall.segap_r_g2_dhcp.dest_port='67'
set firewall.segap_r_g2_dhcp.target='ACCEPT'
set firewall.segap_r_g2_dns=rule
set firewall.segap_r_g2_dns.name='SegAP g2 DNS'
set firewall.segap_r_g2_dns.src='sg_g2'
set firewall.segap_r_g2_dns.family='ipv4'
add_list firewall.segap_r_g2_dns.proto='tcp'
add_list firewall.segap_r_g2_dns.proto='udp'
set firewall.segap_r_g2_dns.dest_ip='192.168.20.1'
set firewall.segap_r_g2_dns.dest_port='53'
set firewall.segap_r_g2_dns.target='ACCEPT'
set firewall.segap_r_g2_ping=rule
set firewall.segap_r_g2_ping.name='SegAP g2 ping'
set firewall.segap_r_g2_ping.src='sg_g2'
set firewall.segap_r_g2_ping.family='ipv4'
set firewall.segap_r_g2_ping.proto='icmp'
add_list firewall.segap_r_g2_ping.icmp_type='echo-request'
set firewall.segap_r_g2_ping.dest_ip='192.168.20.1'
set firewall.segap_r_g2_ping.target='ACCEPT'
set firewall.segap_f_g2_wan=forwarding
set firewall.segap_f_g2_wan.src='sg_g2'
set firewall.segap_f_g2_wan.dest='wan'
set firewall.segap_z_g3=zone
set firewall.segap_z_g3.name='sg_g3'
add_list firewall.segap_z_g3.device='br-sg-g3'
set firewall.segap_z_g3.input='REJECT'
set firewall.segap_z_g3.output='ACCEPT'
set firewall.segap_z_g3.forward='REJECT'
set firewall.segap_r_g3_dhcp=rule
set firewall.segap_r_g3_dhcp.name='SegAP g3 DHCP'
set firewall.segap_r_g3_dhcp.src='sg_g3'
set firewall.segap_r_g3_dhcp.family='ipv4'
set firewall.segap_r_g3_dhcp.proto='udp'
set firewall.segap_r_g3_dhcp.dest_port='67'
set firewall.segap_r_g3_dhcp.target='ACCEPT'
set firewall.segap_r_g3_dns=rule
set firewall.segap_r_g3_dns.name='SegAP g3 DNS'
set firewall.segap_r_g3_dns.src='sg_g3'
set firewall.segap_r_g3_dns.family='ipv4'
add_list firewall.segap_r_g3_dns.proto='tcp'
add_list firewall.segap_r_g3_dns.proto='udp'
set firewall.segap_r_g3_dns.dest_ip='192.168.30.1'
set firewall.segap_r_g3_dns.dest_port='53'
set firewall.segap_r_g3_dns.target='ACCEPT'
set firewall.segap_r_g3_ping=rule
set firewall.segap_r_g3_ping.name='SegAP g3 ping'
set firewall.segap_r_g3_ping.src='sg_g3'
set firewall.segap_r_g3_ping.family='ipv4'
set firewall.segap_r_g3_ping.proto='icmp'
add_list firewall.segap_r_g3_ping.icmp_type='echo-request'
set firewall.segap_r_g3_ping.dest_ip='192.168.30.1'
set firewall.segap_r_g3_ping.target='ACCEPT'
set firewall.segap_f_g3_wan=forwarding
set firewall.segap_f_g3_wan.src='sg_g3'
set firewall.segap_f_g3_wan.dest='wan'
set firewall.segap_z_g4=zone
set firewall.segap_z_g4.name='sg_g4'
add_list firewall.segap_z_g4.device='br-sg-g4'
set firewall.segap_z_g4.input='REJECT'
set firewall.segap_z_g4.output='ACCEPT'
set firewall.segap_z_g4.forward='REJECT'
set firewall.segap_r_g4_dhcp=rule
set firewall.segap_r_g4_dhcp.name='SegAP g4 DHCP'
set firewall.segap_r_g4_dhcp.src='sg_g4'
set firewall.segap_r_g4_dhcp.family='ipv4'
set firewall.segap_r_g4_dhcp.proto='udp'
set firewall.segap_r_g4_dhcp.dest_port='67'
set firewall.segap_r_g4_dhcp.target='ACCEPT'
set firewall.segap_r_g4_dns=rule
set firewall.segap_r_g4_dns.name='SegAP g4 DNS'
set firewall.segap_r_g4_dns.src='sg_g4'
set firewall.segap_r_g4_dns.family='ipv4'
add_list firewall.segap_r_g4_dns.proto='tcp'
add_list firewall.segap_r_g4_dns.proto='udp'
set firewall.segap_r_g4_dns.dest_ip='192.168.40.1'
set firewall.segap_r_g4_dns.dest_port='53'
set firewall.segap_r_g4_dns.target='ACCEPT'
set firewall.segap_r_g4_ping=rule
set firewall.segap_r_g4_ping.name='SegAP g4 ping'
set firewall.segap_r_g4_ping.src='sg_g4'
set firewall.segap_r_g4_ping.family='ipv4'
set firewall.segap_r_g4_ping.proto='icmp'
add_list firewall.segap_r_g4_ping.icmp_type='echo-request'
set firewall.segap_r_g4_ping.dest_ip='192.168.40.1'
set firewall.segap_r_g4_ping.target='ACCEPT'
set firewall.segap_f_g4_wan=forwarding
set firewall.segap_f_g4_wan.src='sg_g4'
set firewall.segap_f_g4_wan.dest='wan'
set firewall.segap_z_g5=zone
set firewall.segap_z_g5.name='sg_g5'
add_list firewall.segap_z_g5.device='br-sg-g5'
set firewall.segap_z_g5.input='REJECT'
set firewall.segap_z_g5.output='ACCEPT'
set firewall.segap_z_g5.forward='REJECT'
set firewall.segap_r_g5_dhcp=rule
set firewall.segap_r_g5_dhcp.name='SegAP g5 DHCP'
set firewall.segap_r_g5_dhcp.src='sg_g5'
set firewall.segap_r_g5_dhcp.family='ipv4'
set firewall.segap_r_g5_dhcp.proto='udp'
set firewall.segap_r_g5_dhcp.dest_port='67'
set firewall.segap_r_g5_dhcp.target='ACCEPT'
set firewall.segap_r_g5_dns=rule
set firewall.segap_r_g5_dns.name='SegAP g5 DNS'
set firewall.segap_r_g5_dns.src='sg_g5'
set firewall.segap_r_g5_dns.family='ipv4'
add_list firewall.segap_r_g5_dns.proto='tcp'
add_list firewall.segap_r_g5_dns.proto='udp'
set firewall.segap_r_g5_dns.dest_ip='192.168.50.1'
set firewall.segap_r_g5_dns.dest_port='53'
set firewall.segap_r_g5_dns.target='ACCEPT'
set firewall.segap_r_g5_ping=rule
set firewall.segap_r_g5_ping.name='SegAP g5 ping'
set firewall.segap_r_g5_ping.src='sg_g5'
set firewall.segap_r_g5_ping.family='ipv4'
set firewall.segap_r_g5_ping.proto='icmp'
add_list firewall.segap_r_g5_ping.icmp_type='echo-request'
set firewall.segap_r_g5_ping.dest_ip='192.168.50.1'
set firewall.segap_r_g5_ping.target='ACCEPT'
set firewall.segap_f_g5_wan=forwarding
set firewall.segap_f_g5_wan.src='sg_g5'
set firewall.segap_f_g5_wan.dest='wan'
set firewall.segap_z_g6=zone
set firewall.segap_z_g6.name='sg_g6'
add_list firewall.segap_z_g6.device='br-sg-g6'
set firewall.segap_z_g6.input='REJECT'
set firewall.segap_z_g6.output='ACCEPT'
set firewall.segap_z_g6.forward='REJECT'
set firewall.segap_r_g6_dhcp=rule
set firewall.segap_r_g6_dhcp.name='SegAP g6 DHCP'
set firewall.segap_r_g6_dhcp.src='sg_g6'
set firewall.segap_r_g6_dhcp.family='ipv4'
set firewall.segap_r_g6_dhcp.proto='udp'
set firewall.segap_r_g6_dhcp.dest_port='67'
set firewall.segap_r_g6_dhcp.target='ACCEPT'
set firewall.segap_r_g6_dns=rule
set firewall.segap_r_g6_dns.name='SegAP g6 DNS'
set firewall.segap_r_g6_dns.src='sg_g6'
set firewall.segap_r_g6_dns.family='ipv4'
add_list firewall.segap_r_g6_dns.proto='tcp'
add_list firewall.segap_r_g6_dns.proto='udp'
set firewall.segap_r_g6_dns.dest_ip='192.168.60.1'
set firewall.segap_r_g6_dns.dest_port='53'
set firewall.segap_r_g6_dns.target='ACCEPT'
set firewall.segap_r_g6_ping=rule
set firewall.segap_r_g6_ping.name='SegAP g6 ping'
set firewall.segap_r_g6_ping.src='sg_g6'
set firewall.segap_r_g6_ping.family='ipv4'
set firewall.segap_r_g6_ping.proto='icmp'
add_list firewall.segap_r_g6_ping.icmp_type='echo-request'
set firewall.segap_r_g6_ping.dest_ip='192.168.60.1'
set firewall.segap_r_g6_ping.target='ACCEPT'
set firewall.segap_f_g6_wan=forwarding
set firewall.segap_f_g6_wan.src='sg_g6'
set firewall.segap_f_g6_wan.dest='wan'
commit firewall
EOF
fw4 reload
cat > /tmp/segap/segap.nft <<'EOF'
#!/usr/sbin/nft -f
# SegAP: written by segapd, do not edit.
table inet segap
delete table inet segap

table inet segap {
	# Wired: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_g1 {
		type ether_addr . ipv4_addr
	}

	chain src_g1 {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_g1 return
		counter drop
	}

	# Auto: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_g2 {
		type ether_addr . ipv4_addr
	}

	chain src_g2 {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_g2 return
		counter drop
	}

	# Board only: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_g3 {
		type ether_addr . ipv4_addr
	}

	chain src_g3 {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_g3 return
		counter drop
	}

	# Repeater: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_g4 {
		type ether_addr . ipv4_addr
	}

	chain src_g4 {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_g4 return
		counter drop
	}

	# Modem: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_g5 {
		type ether_addr . ipv4_addr
	}

	chain src_g5 {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_g5 return
		counter drop
	}

	# Default: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_g6 {
		type ether_addr . ipv4_addr
	}

	chain src_g6 {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_g6 return
		counter drop
	}

	chain input {
		type filter hook input priority -5; policy accept;
		iifname "br-sg*" meta nfproto ipv6 drop
		iifname "br-sg-g1" jump src_g1
		iifname "br-sg-g2" jump src_g2
		iifname "br-sg-g3" jump src_g3
		iifname "br-sg-g4" jump src_g4
		iifname "br-sg-g5" jump src_g5
		iifname "br-sg-g6" jump src_g6
	}

	chain forward {
		type filter hook forward priority -5; policy accept;
		iifname "br-sg*" meta nfproto ipv6 drop
		oifname "br-sg*" meta nfproto ipv6 drop
		iifname "br-sg-g1" jump src_g1
		iifname "br-sg-g2" jump src_g2
		iifname "br-sg-g3" jump src_g3
		iifname "br-sg-g4" jump src_g4
		iifname "br-sg-g5" jump src_g5
		iifname "br-sg-g6" jump src_g6
		iifname "br-sg*" oifname "br-lan" counter drop
		iifname "br-lan" oifname "br-sg*" counter drop
	}

	chain mangle_forward {
		type filter hook forward priority mangle; policy accept;
		iifname "br-sg*" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
		oifname "br-sg*" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
	}
}
EOF
nft -f /tmp/segap/segap.nft
cat > /etc/segap-wifi/segap-2g.psk <<'EOF'
vlanid=1 00:00:00:00:00:00 password-g1-10
vlanid=2 00:00:00:00:00:00 password-g2-20
vlanid=3 00:00:00:00:00:00 password-g3-30
vlanid=4 00:00:00:00:00:00 password-g4-40
vlanid=5 00:00:00:00:00:00 password-g5-50
vlanid=6 00:00:00:00:00:00 password-g6-60
EOF
cat > /etc/segap-wifi/segap-2g.vlan <<'EOF'
1 segap-2g-v1
2 segap-2g-v2
3 segap-2g-v3
4 segap-2g-v4
5 segap-2g-v5
6 segap-2g-v6
EOF
cat > /etc/segap/radio-orig.json <<'EOF'
{
  "radio0": {
    "channel": "auto",
    "htmode": "HT40",
    "txpower": ""
  }
}
EOF
uci -t /tmp/segap/.uci batch <<'EOF'
set wireless.segap_ap_2g=wifi-iface
set wireless.segap_ap_2g.device='radio0'
set wireless.segap_ap_2g.mode='ap'
set wireless.segap_ap_2g.ifname='segap-2g'
set wireless.segap_ap_2g.ssid='SegAP'
set wireless.segap_ap_2g.hidden='0'
set wireless.segap_ap_2g.maxassoc='10'
set wireless.segap_ap_2g.isolate='1'
set wireless.segap_ap_2g.encryption='psk2'
set wireless.segap_ap_2g.key='password-g1-10'
set wireless.segap_ap_2g.dynamic_vlan='2'
set wireless.segap_ap_2g.wpa_psk_file='/etc/segap-wifi/segap-2g.psk'
set wireless.segap_ap_2g.vlan_file='/etc/segap-wifi/segap-2g.vlan'
set wireless.segap_v_2g_1=wifi-vlan
set wireless.segap_v_2g_1.iface='segap_ap_2g'
set wireless.segap_v_2g_1.name='v1'
set wireless.segap_v_2g_1.vid='1'
set wireless.segap_s_2g_1=wifi-station
set wireless.segap_s_2g_1.iface='segap_ap_2g'
set wireless.segap_s_2g_1.key='password-g1-10'
set wireless.segap_s_2g_1.vid='1'
set wireless.segap_v_2g_2=wifi-vlan
set wireless.segap_v_2g_2.iface='segap_ap_2g'
set wireless.segap_v_2g_2.name='v2'
set wireless.segap_v_2g_2.vid='2'
set wireless.segap_s_2g_2=wifi-station
set wireless.segap_s_2g_2.iface='segap_ap_2g'
set wireless.segap_s_2g_2.key='password-g2-20'
set wireless.segap_s_2g_2.vid='2'
set wireless.segap_v_2g_3=wifi-vlan
set wireless.segap_v_2g_3.iface='segap_ap_2g'
set wireless.segap_v_2g_3.name='v3'
set wireless.segap_v_2g_3.vid='3'
set wireless.segap_s_2g_3=wifi-station
set wireless.segap_s_2g_3.iface='segap_ap_2g'
set wireless.segap_s_2g_3.key='password-g3-30'
set wireless.segap_s_2g_3.vid='3'
set wireless.segap_v_2g_4=wifi-vlan
set wireless.segap_v_2g_4.iface='segap_ap_2g'
set wireless.segap_v_2g_4.name='v4'
set wireless.segap_v_2g_4.vid='4'
set wireless.segap_s_2g_4=wifi-station
set wireless.segap_s_2g_4.iface='segap_ap_2g'
set wireless.segap_s_2g_4.key='password-g4-40'
set wireless.segap_s_2g_4.vid='4'
set wireless.segap_v_2g_5=wifi-vlan
set wireless.segap_v_2g_5.iface='segap_ap_2g'
set wireless.segap_v_2g_5.name='v5'
set wireless.segap_v_2g_5.vid='5'
set wireless.segap_s_2g_5=wifi-station
set wireless.segap_s_2g_5.iface='segap_ap_2g'
set wireless.segap_s_2g_5.key='password-g5-50'
set wireless.segap_s_2g_5.vid='5'
set wireless.segap_v_2g_6=wifi-vlan
set wireless.segap_v_2g_6.iface='segap_ap_2g'
set wireless.segap_v_2g_6.name='v6'
set wireless.segap_v_2g_6.vid='6'
set wireless.segap_s_2g_6=wifi-station
set wireless.segap_s_2g_6.iface='segap_ap_2g'
set wireless.segap_s_2g_6.key='password-g6-60'
set wireless.segap_s_2g_6.vid='6'
set wireless.radio0.channel='6'
set wireless.radio0.htmode='HT20'
commit wireless
EOF
wifi reload radio0
ip rule add pref 891 to 192.168.10.0/24 lookup main
ip rule add pref 892 to 192.168.20.0/24 lookup main
ip rule add pref 893 to 192.168.30.0/24 lookup main
ip rule add pref 894 to 192.168.40.0/24 lookup main
ip rule add pref 895 to 192.168.50.0/24 lookup main
ip rule add pref 896 to 192.168.60.0/24 lookup main
ip rule add pref 941 iif br-sg-g1 lookup main suppress_prefixlength 0
ip rule add pref 961 iif br-sg-g1 lookup 61101
ip rule add pref 943 iif br-sg-g3 lookup main suppress_prefixlength 0
ip rule add pref 963 iif br-sg-g3 lookup 61103
ip rule add pref 944 iif br-sg-g4 lookup main suppress_prefixlength 0
ip rule add pref 964 iif br-sg-g4 lookup 61104
ip rule add pref 945 iif br-sg-g5 lookup main suppress_prefixlength 0
ip rule add pref 965 iif br-sg-g5 lookup 61105
ip route replace default via 192.168.112.1 dev wan table 61101
ip route replace unreachable default table 61103
ip route replace unreachable default table 61105
