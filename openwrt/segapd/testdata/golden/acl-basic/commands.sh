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
cat > /tmp/dnsmasq.d/segap.conf <<'EOF'
# SegAP networks: written by segapd, do not edit.

# Home (192.168.10.0/24)
dhcp-range=set:sg-g1,192.168.10.100,192.168.10.200,255.255.255.0,12h
dhcp-option=tag:sg-g1,3,192.168.10.1
dhcp-option=tag:sg-g1,6,1.1.1.1,8.8.8.8

# Office (192.168.20.0/24)
dhcp-range=set:sg-g2,192.168.20.100,192.168.20.200,255.255.255.0,12h
dhcp-option=tag:sg-g2,3,192.168.20.1
dhcp-option=tag:sg-g2,6,1.1.1.1,8.8.8.8

# IoT (192.168.30.0/24)
dhcp-range=set:sg-g3,192.168.30.100,192.168.30.200,255.255.255.0,12h
dhcp-option=tag:sg-g3,3,192.168.30.1
dhcp-option=tag:sg-g3,6,1.1.1.1,8.8.8.8
EOF
/etc/init.d/dnsmasq restart
uci -t /tmp/segap/.uci batch <<'EOF'
set firewall.segap_acl_1=rule
set firewall.segap_acl_1.name='SegAP ACL r1'
set firewall.segap_acl_1.src='sg_g3'
set firewall.segap_acl_1.dest='sg_g1'
set firewall.segap_acl_1.family='ipv4'
set firewall.segap_acl_1.proto='tcp'
set firewall.segap_acl_1.dest_port='631 9100'
set firewall.segap_acl_1.target='ACCEPT'
set firewall.segap_acl_2=rule
set firewall.segap_acl_2.name='SegAP ACL r2'
set firewall.segap_acl_2.src='sg_g1'
set firewall.segap_acl_2.dest='sg_g2'
set firewall.segap_acl_2.family='ipv4'
set firewall.segap_acl_2.proto='all'
set firewall.segap_acl_2.target='REJECT'
set firewall.segap_acl_3=rule
set firewall.segap_acl_3.name='SegAP ACL r3'
set firewall.segap_acl_3.src='sg_g3'
set firewall.segap_acl_3.dest='wan'
add_list firewall.segap_acl_3.dest_ip='!10.0.0.0/8'
add_list firewall.segap_acl_3.dest_ip='!172.16.0.0/12'
add_list firewall.segap_acl_3.dest_ip='!192.168.0.0/16'
add_list firewall.segap_acl_3.dest_ip='!100.64.0.0/10'
add_list firewall.segap_acl_3.dest_ip='!169.254.0.0/16'
set firewall.segap_acl_3.family='ipv4'
set firewall.segap_acl_3.proto='all'
set firewall.segap_acl_3.target='REJECT'
set firewall.segap_acl_4=rule
set firewall.segap_acl_4.name='SegAP ACL r4'
set firewall.segap_acl_4.src='sg_g2'
set firewall.segap_acl_4.dest='*'
add_list firewall.segap_acl_4.dest_ip='100.101.1.7/32'
set firewall.segap_acl_4.family='ipv4'
set firewall.segap_acl_4.proto='tcp'
set firewall.segap_acl_4.dest_port='22'
set firewall.segap_acl_4.target='ACCEPT'
set firewall.segap_acl_5=rule
set firewall.segap_acl_5.name='SegAP ACL r5'
set firewall.segap_acl_5.src='sg_g2'
set firewall.segap_acl_5.dest='*'
add_list firewall.segap_acl_5.dest_ip='100.64.0.0/10'
set firewall.segap_acl_5.family='ipv4'
set firewall.segap_acl_5.proto='all'
set firewall.segap_acl_5.target='REJECT'
set firewall.segap_acl_6=rule
set firewall.segap_acl_6.name='SegAP ACL r6'
set firewall.segap_acl_6.src='*'
add_list firewall.segap_acl_6.src_ip='10.8.0.0/16'
set firewall.segap_acl_6.dest='sg_g1'
set firewall.segap_acl_6.family='ipv4'
add_list firewall.segap_acl_6.proto='tcp'
add_list firewall.segap_acl_6.proto='udp'
set firewall.segap_acl_6.dest_port='8000-8100'
set firewall.segap_acl_6.target='ACCEPT'
set firewall.segap_acl_7=rule
set firewall.segap_acl_7.name='SegAP ACL r7'
set firewall.segap_acl_7.src='sg_g1'
set firewall.segap_acl_7.family='ipv4'
set firewall.segap_acl_7.proto='tcp'
set firewall.segap_acl_7.dest_port='22'
set firewall.segap_acl_7.target='ACCEPT'
set firewall.segap_acl_8=rule
set firewall.segap_acl_8.name='SegAP ACL r8'
set firewall.segap_acl_8.src='sg_g2'
set firewall.segap_acl_8.dest='sg_g3'
set firewall.segap_acl_8.family='ipv4'
set firewall.segap_acl_8.proto='all'
set firewall.segap_acl_8.target='ACCEPT'
set firewall.segap_acl_9=rule
set firewall.segap_acl_9.name='SegAP ACL r11'
set firewall.segap_acl_9.src='sg_g1'
add_list firewall.segap_acl_9.src_ip='192.168.0.0/16'
set firewall.segap_acl_9.dest='sg_g2'
set firewall.segap_acl_9.family='ipv4'
set firewall.segap_acl_9.proto='icmp'
set firewall.segap_acl_9.target='ACCEPT'
set firewall.segap_acl_10=rule
set firewall.segap_acl_10.name='SegAP ACL r11'
set firewall.segap_acl_10.src='sg_g3'
add_list firewall.segap_acl_10.src_ip='192.168.0.0/16'
set firewall.segap_acl_10.dest='sg_g2'
set firewall.segap_acl_10.family='ipv4'
set firewall.segap_acl_10.proto='icmp'
set firewall.segap_acl_10.target='ACCEPT'
set firewall.segap_acl_11=rule
set firewall.segap_acl_11.name='SegAP ACL r11'
set firewall.segap_acl_11.src='*'
add_list firewall.segap_acl_11.src_ip='192.168.0.0/16'
add_list firewall.segap_acl_11.src_ip='!192.168.10.0/24'
add_list firewall.segap_acl_11.src_ip='!192.168.20.0/24'
add_list firewall.segap_acl_11.src_ip='!192.168.30.0/24'
set firewall.segap_acl_11.dest='sg_g2'
set firewall.segap_acl_11.family='ipv4'
set firewall.segap_acl_11.proto='icmp'
set firewall.segap_acl_11.target='ACCEPT'
set firewall.segap_acl_12=rule
set firewall.segap_acl_12.name='SegAP ACL r13#2'
set firewall.segap_acl_12.src='sg_g3'
add_list firewall.segap_acl_12.src_ip='192.168.30.0/25'
set firewall.segap_acl_12.dest='sg_g1'
set firewall.segap_acl_12.family='ipv4'
set firewall.segap_acl_12.proto='udp'
set firewall.segap_acl_12.dest_port='53'
set firewall.segap_acl_12.target='REJECT'
set firewall.segap_acl_13=rule
set firewall.segap_acl_13.name='SegAP ACL r14'
set firewall.segap_acl_13.src='sg_g2'
add_list firewall.segap_acl_13.src_ip='192.168.16.0/20'
set firewall.segap_acl_13.family='ipv4'
set firewall.segap_acl_13.proto='tcp'
set firewall.segap_acl_13.dest_port='22'
set firewall.segap_acl_13.target='REJECT'
set firewall.segap_acl_14=rule
set firewall.segap_acl_14.name='SegAP ACL r14'
set firewall.segap_acl_14.src='sg_g3'
add_list firewall.segap_acl_14.src_ip='192.168.16.0/20'
set firewall.segap_acl_14.family='ipv4'
set firewall.segap_acl_14.proto='tcp'
set firewall.segap_acl_14.dest_port='22'
set firewall.segap_acl_14.target='REJECT'
set firewall.segap_acl_15=rule
set firewall.segap_acl_15.name='SegAP ACL r14'
set firewall.segap_acl_15.src='sg_g2'
add_list firewall.segap_acl_15.src_ip='192.168.16.0/20'
set firewall.segap_acl_15.dest='wan'
add_list firewall.segap_acl_15.dest_ip='!10.0.0.0/8'
add_list firewall.segap_acl_15.dest_ip='!172.16.0.0/12'
add_list firewall.segap_acl_15.dest_ip='!192.168.0.0/16'
add_list firewall.segap_acl_15.dest_ip='!100.64.0.0/10'
add_list firewall.segap_acl_15.dest_ip='!169.254.0.0/16'
set firewall.segap_acl_15.family='ipv4'
set firewall.segap_acl_15.proto='tcp'
set firewall.segap_acl_15.dest_port='22'
set firewall.segap_acl_15.target='REJECT'
set firewall.segap_acl_16=rule
set firewall.segap_acl_16.name='SegAP ACL r14'
set firewall.segap_acl_16.src='sg_g3'
add_list firewall.segap_acl_16.src_ip='192.168.16.0/20'
set firewall.segap_acl_16.dest='wan'
add_list firewall.segap_acl_16.dest_ip='!10.0.0.0/8'
add_list firewall.segap_acl_16.dest_ip='!172.16.0.0/12'
add_list firewall.segap_acl_16.dest_ip='!192.168.0.0/16'
add_list firewall.segap_acl_16.dest_ip='!100.64.0.0/10'
add_list firewall.segap_acl_16.dest_ip='!169.254.0.0/16'
set firewall.segap_acl_16.family='ipv4'
set firewall.segap_acl_16.proto='tcp'
set firewall.segap_acl_16.dest_port='22'
set firewall.segap_acl_16.target='REJECT'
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
set firewall.segap_f_g1_to_g2=forwarding
set firewall.segap_f_g1_to_g2.src='sg_g1'
set firewall.segap_f_g1_to_g2.dest='sg_g2'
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
set firewall.segap_f_g2_to_g3=forwarding
set firewall.segap_f_g2_to_g3.src='sg_g2'
set firewall.segap_f_g2_to_g3.dest='sg_g3'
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
commit firewall
EOF
fw4 reload
cat > /tmp/segap/segap.nft <<'EOF'
#!/usr/sbin/nft -f
# SegAP: written by segapd, do not edit.
table inet segap
delete table inet segap

table inet segap {
	# Home: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_g1 {
		type ether_addr . ipv4_addr
	}

	chain src_g1 {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_g1 return
		counter drop
	}

	# Office: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_g2 {
		type ether_addr . ipv4_addr
	}

	chain src_g2 {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_g2 return
		counter drop
	}

	# IoT: (MAC . IP) pairs from fixed IPs and DHCP leases
	set ok_g3 {
		type ether_addr . ipv4_addr
	}

	chain src_g3 {
		udp sport 68 udp dport 67 return
		ether saddr . ip saddr @ok_g3 return
		counter drop
	}

	chain input {
		type filter hook input priority -5; policy accept;
		iifname "br-sg*" meta nfproto ipv6 drop
		iifname "br-sg-g1" jump src_g1
		iifname "br-sg-g2" jump src_g2
		iifname "br-sg-g3" jump src_g3
	}

	chain forward {
		type filter hook forward priority -5; policy accept;
		iifname "br-sg*" meta nfproto ipv6 drop
		oifname "br-sg*" meta nfproto ipv6 drop
		iifname "br-sg-g1" jump src_g1
		iifname "br-sg-g2" jump src_g2
		iifname "br-sg-g3" jump src_g3
		iifname "br-sg*" oifname "br-lan" counter drop
		iifname "br-lan" oifname "br-sg*" counter drop
	}

	chain mangle_forward {
		type filter hook forward priority mangle; policy accept;
		iifname "br-sg*" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
		oifname "br-sg*" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
	}

	# access to the tailnet through the router's own Tailscale
	chain srcnat {
		type nat hook postrouting priority srcnat; policy accept;
		oifname "tailscale0" ip saddr 192.168.20.0/24 masquerade
	}
}
EOF
nft -f /tmp/segap/segap.nft
cat > /etc/segap-wifi/segap-2g.psk <<'EOF'
vlanid=1 00:00:00:00:00:00 password-g1-10
vlanid=2 00:00:00:00:00:00 password-g2-20
vlanid=3 00:00:00:00:00:00 password-g3-30
EOF
cat > /etc/segap-wifi/segap-2g.vlan <<'EOF'
1 segap-2g-v1
2 segap-2g-v2
3 segap-2g-v3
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
set wireless.radio0.channel='6'
set wireless.radio0.htmode='HT20'
commit wireless
EOF
wifi reload radio0
ip rule add pref 891 to 192.168.10.0/24 lookup main
ip rule add pref 892 to 192.168.20.0/24 lookup main
ip rule add pref 893 to 192.168.30.0/24 lookup main
ip rule add pref 902 to 100.64.0.0/10 iif br-sg-g2 lookup 52
