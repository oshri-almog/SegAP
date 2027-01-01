# Uplinks
t_uplink() { plain uplink "" $C/segap_net/src/uplink_rules.[ch]; }
t_uplinks() {       # uplink.c is included by the test itself; with IDF's own lwIP
    local d=$OUT/uplinks S=$C/segap_net/src L=$IDF/components/lwip/lwip
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_up test/agent/shim $C/segap/include "$d/" || return 1
    cp -r $L/src "$d/lwip"
    cp -r $L/contrib/ports/unix/port/include "$d/unix"
    cp $S/{net,uplink,probe,uplink_rules,net_rules,net_old}.c $S/{net_int,up_int,uplink_rules,net_rules,net_old}.h "$J"/cJSON.[ch] test/test_uplinks.c "$d/src/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -I fake_up -I shim -I include -I src -I lwip/include -I unix \
        src/{test_uplinks,net,probe,uplink_rules,net_rules,net_old,cJSON}.c lwip/core/{def,inet_chksum,init,ip,mem,memp,netif,pbuf,raw,timeouts}.c lwip/core/ipv4/{icmp,ip4,ip4_addr,ip4_frag}.c \
        -lm -o t && timeout 300 ./t)
}
