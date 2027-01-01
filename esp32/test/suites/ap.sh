# Wi-Fi, hotspot, ports
t_wifi() { plain wifi "" $C/segap_net/src/{wifi_rules,net_rules}.[ch]; }
t_hosted_fix() { plain hosted_fix "-DCONFIG_ESP_HOSTED_SDIO_TX_Q_SIZE=20" test/fake_hosted/*.h $C/segap_net/src/hosted_fix.c; }
t_ports() {     # the real headers of segap, over a fake segap/core.h and ESP-IDF
    plain ports "-I fake_ports -I include -Wno-unused-parameter" test/fake_ports $C/segap/include $C/segap_net/src/{ports,wifi_rules,net_rules}.c $C/segap_net/src/{wifi_rules,net_rules,ap_int}.h
}
# With ESP-IDF's DHCP server and lwIP
t_dhcp() {
    local d=$OUT/dhcp l=$IDF/components/lwip
    rm -rf "$d"; mkdir -p "$d/apps" "$d/include"
    cp -r "$l/lwip/src" "$d/" && cp -r "$l/lwip/contrib/ports/unix/port/include" "$d/port" && cp -r "$l/apps/dhcpserver" "$d/apps/" && cp -r "$l/include/apps" "$d/include/" || return 1
    cp test/fake_dhcp/*.h test/test_dhcp.c $C/segap_net/src/dhcp_fixed.[ch] "$d/"
    (cd "$d" && gcc $F -fsanitize=address,undefined -Wno-unused-parameter -Wno-sign-compare -Wno-address -I . -I include/apps -I src/include -I port -o t test_dhcp.c dhcp_fixed.c apps/dhcpserver/dhcpserver.c \
        src/core/{def,inet_chksum,init,ip,mem,memp,netif,pbuf,stats,sys,timeouts,udp}.c src/core/ipv4/{etharp,icmp,ip4,ip4_addr,ip4_frag}.c src/netif/ethernet.c && timeout 120 ./t)
}
