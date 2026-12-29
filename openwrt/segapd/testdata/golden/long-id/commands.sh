#!/bin/sh
# What segapd runs to apply this config on a router where SegAP is not set up yet.

ip link add name br-sgh40edd997a address 02:5e:dc:6b:43:13 type bridge
echo 1 > /proc/sys/net/ipv6/conf/br-sgh40edd997a/disable_ipv6
echo 0 > /proc/sys/net/ipv4/conf/br-sgh40edd997a/send_redirects
ip addr replace 192.168.10.1/24 dev br-sgh40edd997a
ip link set dev br-sgh40edd997a up
ip link add name br-sg-g2 address 02:5e:a8:57:01:9a type bridge
echo 1 > /proc/sys/net/ipv6/conf/br-sg-g2/disable_ipv6
echo 0 > /proc/sys/net/ipv4/conf/br-sg-g2/send_redirects
ip addr replace 192.168.20.1/24 dev br-sg-g2
ip link set dev br-sg-g2 up
cat > /tmp/dnsmasq.d/segap.conf <<'EOF'
# SegAP networks: written by segapd, do not edit.

# Long (192.168.10.0/24)
dhcp-range=set:sg-averyveryverylon,192.168.10.100,192.168.10.200,255.255.255.0,12h
dhcp-option=tag:sg-averyveryverylon,3,192.168.10.1
dhcp-option=tag:sg-averyveryverylon,6,1.1.1.1,8.8.8.8

# Short (192.168.20.0/24)
dhcp-range=set:sg-g2,192.168.20.100,192.168.20.200,255.255.255.0,12h
dhcp-option=tag:sg-g2,3,192.168.20.1
dhcp-option=tag:sg-g2,6,1.1.1.1,8.8.8.8
EOF
/etc/init.d/dnsmasq restart
uci -t /tmp/segap/.uci batch <<'EOF'
set firewall.segap_z_averyveryverylon=zone
set firewall.segap_z_averyveryverylon.name='sgh40edd997'
add_list firewall.segap_z_averyveryverylon.device='br-sgh40edd997a'
set firewall.segap_z_averyveryverylon.input='REJECT'
set firewall.segap_z_averyveryverylon.output='ACCEPT'
set firewall.segap_z_averyveryverylon.forward='REJECT'
set firewall.segap_r_averyveryverylon_dhcp=rule
set firewall.segap_r_averyveryverylon_dhcp.name='SegAP averyveryverylon DHCP'
set firewall.segap_r_averyveryverylon_dhcp.src='sgh40edd997'
set firewall.segap_r_averyveryverylon_dhcp.family='ipv4'
set firewall.segap_r_averyveryverylon_dhcp.proto='udp'
set firewall.segap_r_averyveryverylon_dhcp.dest_port='67'
set firewall.segap_r_averyveryverylon_dhcp.target='ACCEPT'
set firewall.segap_r_averyveryverylon_dns=rule
set firewall.segap_r_averyveryverylon_dns.name='SegAP averyveryverylon DNS'
set firewall.segap_r_averyveryverylon_dns.src='sgh40edd997'
set firewall.segap_r_averyveryverylon_dns.family='ipv4'
add_list firewall.segap_r_averyveryverylon_dns.proto='tcp'
add_list firewall.segap_r_averyveryverylon_dns.proto='udp'
set firewall.segap_r_averyveryverylon_dns.dest_ip='192.168.10.1'
set firewall.segap_r_averyveryverylon_dns.dest_port='53'
set firewall.segap_r_averyveryverylon_dns.target='ACCEPT'
set firewall.segap_r_averyveryverylon_ping=rule
set firewall.segap_r_averyveryverylon_ping.name='SegAP averyveryverylon ping'
set firewall.segap_r_averyveryverylon_ping.src='sgh40edd997'
set firewall.segap_r_averyveryverylon_ping.family='ipv4'
set firewall.segap_r_averyveryverylon_ping.proto='icmp'
add_list firewall.segap_r_averyveryverylon_ping.icmp_type='echo-request'
set firewall.segap_r_averyveryverylon_ping.dest_ip='192.168.10.1'
set firewall.segap_r_averyveryverylon_ping.target='ACCEPT'
set firewall.segap_f_averyveryverylon_wan=forwarding
set firewall.segap_f_averyveryverylon_wan.src='sgh40edd997'
set firewall.segap_f_averyveryverylon_wan.dest='wan'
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
set firewall.segap_f_g2_to_averyveryverylon=forwarding
set firewall.segap_f_g2_to_averyveryverylon.src='sg_g2'
set firewall.segap_f_g2_to_averyveryverylon.dest='sgh40edd997'
commit firewall
EOF
fw4 reload
cat > /tmp/segap/segap.nft <<'EOF'
#!/usr/sbin/nft -f
# SegAP: written by segapd, do not edit.
table inet segap
delete table inet segap

table inet segap {
	# Long: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_averyveryverylon {
		type ether_addr . ipv4_addr
	}

	chain src_averyveryverylon {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_averyveryverylon return
		counter drop
	}

	# Short: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_g2 {
		type ether_addr . ipv4_addr
	}

	chain src_g2 {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_g2 return
		counter drop
	}

	chain input {
		type filter hook input priority -5; policy accept;
		iifname "br-sg*" meta nfproto ipv6 drop
		iifname "br-sgh40edd997a" jump src_averyveryverylon
		iifname "br-sg-g2" jump src_g2
	}

	chain forward {
		type filter hook forward priority -5; policy accept;
		iifname "br-sg*" meta nfproto ipv6 drop
		oifname "br-sg*" meta nfproto ipv6 drop
		iifname "br-sgh40edd997a" jump src_averyveryverylon
		iifname "br-sg-g2" jump src_g2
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
EOF
cat > /etc/segap-wifi/segap-2g.vlan <<'EOF'
1 segap-2g-v1
2 segap-2g-v2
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
set wireless.radio0.channel='6'
set wireless.radio0.htmode='HT20'
commit wireless
EOF
wifi reload radio0
ip rule add pref 891 to 192.168.10.0/24 lookup main
ip rule add pref 892 to 192.168.20.0/24 lookup main
