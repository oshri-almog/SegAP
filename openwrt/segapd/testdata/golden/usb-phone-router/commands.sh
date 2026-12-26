#!/bin/sh
# What segapd runs to apply this config on a router where SegAP is not set up yet.

ip link add name br-sg-g1 address 02:5e:5c:65:80:37 type bridge
echo 1 > /proc/sys/net/ipv6/conf/br-sg-g1/disable_ipv6
echo 0 > /proc/sys/net/ipv4/conf/br-sg-g1/send_redirects
ip addr replace 192.168.10.1/24 dev br-sg-g1
ip link set dev br-sg-g1 up
cat > /tmp/dnsmasq.d/segap.conf <<'EOF'
# SegAP networks: written by segapd, do not edit.

# Home (192.168.10.0/24)
dhcp-range=set:sg-g1,192.168.10.100,192.168.10.200,255.255.255.0,12h
dhcp-option=tag:sg-g1,3,192.168.10.1
dhcp-option=tag:sg-g1,6,1.1.1.1,8.8.8.8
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
set firewall.segap_f_g1_to_u1=forwarding
set firewall.segap_f_g1_to_u1.src='sg_g1'
set firewall.segap_f_g1_to_u1.dest='su_u1'
set firewall.segap_u_u1=zone
set firewall.segap_u_u1.name='su_u1'
add_list firewall.segap_u_u1.device='usb0'
set firewall.segap_u_u1.input='REJECT'
set firewall.segap_u_u1.output='ACCEPT'
set firewall.segap_u_u1.forward='REJECT'
set firewall.segap_r_u_u1_ping=rule
set firewall.segap_r_u_u1_ping.name='SegAP USB u1 ping'
set firewall.segap_r_u_u1_ping.src='su_u1'
set firewall.segap_r_u_u1_ping.family='ipv4'
set firewall.segap_r_u_u1_ping.proto='icmp'
add_list firewall.segap_r_u_u1_ping.icmp_type='echo-request'
set firewall.segap_r_u_u1_ping.target='ACCEPT'
set firewall.segap_f_u_u1_wan=forwarding
set firewall.segap_f_u_u1_wan.src='su_u1'
set firewall.segap_f_u_u1_wan.dest='wan'
set firewall.segap_f_u_u1_to_g1=forwarding
set firewall.segap_f_u_u1_to_g1.src='su_u1'
set firewall.segap_f_u_u1_to_g1.dest='sg_g1'
set firewall.segap_r_u_u1_tailnet=rule
set firewall.segap_r_u_u1_tailnet.name='SegAP USB u1 tailnet'
set firewall.segap_r_u_u1_tailnet.src='su_u1'
set firewall.segap_r_u_u1_tailnet.dest='*'
set firewall.segap_r_u_u1_tailnet.device='tailscale0'
set firewall.segap_r_u_u1_tailnet.direction='out'
set firewall.segap_r_u_u1_tailnet.family='ipv4'
set firewall.segap_r_u_u1_tailnet.proto='all'
set firewall.segap_r_u_u1_tailnet.target='ACCEPT'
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

	# USB link Board u1 (usb0): what may come from the board's side
	chain usb_in_u1 {
		ip saddr 10.48.1.1 counter drop
		ip saddr { 10.48.1.0/24, 192.168.150.0/24 } return
		counter drop
	}

	chain input {
		type filter hook input priority -5; policy accept;
		iifname "br-sg*" meta nfproto ipv6 drop
		iifname "br-sg-g1" jump src_g1
		iifname { "eth2", "usb0" } meta nfproto ipv6 drop
		iifname "eth2" counter drop
	}

	chain forward {
		type filter hook forward priority -5; policy accept;
		iifname "br-sg*" meta nfproto ipv6 drop
		oifname "br-sg*" meta nfproto ipv6 drop
		iifname "br-sg-g1" jump src_g1
		iifname "br-sg*" oifname "br-lan" counter drop
		iifname "br-lan" oifname "br-sg*" counter drop
		iifname { "eth2", "usb0" } meta nfproto ipv6 drop
		oifname { "eth2", "usb0" } meta nfproto ipv6 drop
		iifname "usb0" jump usb_in_u1
		iifname "eth2" counter drop
		oifname "eth2" counter drop
	}

	chain mangle_forward {
		type filter hook forward priority mangle; policy accept;
		iifname "br-sg*" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
		oifname "br-sg*" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
		iifname "usb0" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
		oifname "usb0" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu
	}

	# access to the tailnet through the router's own Tailscale
	chain srcnat {
		type nat hook postrouting priority srcnat; policy accept;
		oifname "tailscale0" ip saddr { 10.48.1.0/24, 192.168.150.0/24 } masquerade
	}
}
EOF
nft -f /tmp/segap/segap.nft
cat > /etc/segap-wifi/segap-2g.psk <<'EOF'
vlanid=1 00:00:00:00:00:00 password-g1-10
EOF
cat > /etc/segap-wifi/segap-2g.vlan <<'EOF'
1 segap-2g-v1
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
set wireless.radio0.channel='6'
set wireless.radio0.htmode='HT20'
commit wireless
EOF
wifi reload radio0
ip rule add pref 891 to 192.168.10.0/24 lookup main
ip rule add pref 909 to 100.64.0.0/10 iif usb0 lookup 52
