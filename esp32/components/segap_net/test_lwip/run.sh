#!/bin/bash
# Builds IDF's lwIP with segap_net's forwarding for the PC and runs test_lwip.c: once with address and undefined-behaviour checks, once
# optimised for the time per packet. In WSL, from anywhere. WHAT=test or WHAT=speed: only that one.
set -e
here=$(cd "$(dirname "$0")" && pwd); esp=$(cd "$here/../../.." && pwd); idf=${IDF:-/mnt/c/esp/v5.5.5/esp-idf}/components
t=${KEEP:-$(mktemp -d)}; [ -n "$KEEP" ] || trap 'rm -rf "$t"' EXIT      # KEEP=folder: lwIP is compiled only once (another folder after a change of stub/lwipopts.h)
L=$idf/lwip/lwip
if [ ! -d "$t/lwip_src" ]; then         # from /mnt/c everything is slow
    mkdir -p "$t/lwip_src"
    cp "$L"/src/core/{def,inet_chksum,init,ip,mem,memp,netif,pbuf,raw,stats,sys,tcp,tcp_in,tcp_out,timeouts,udp}.c "$L"/src/core/ipv4/*.c "$L"/src/netif/ethernet.c "$t/lwip_src"
    cp -r "$L/src/include" "$t/inc"; cp -r "$L"/contrib/ports/unix/port/include/* "$t/inc"; cp "$idf/json/cJSON/cJSON.h" "$t/inc"
fi
(cd "$t" && rm -rf seg stub hooks shim segap)
cp -r "$here/stub" "$t"; cp -r "$here/../lwip" "$t/hooks"; cp -r "$esp/test/agent/shim" "$t"; cp -r "$esp/components/segap/include" "$t/segap"
mkdir "$t/seg"; cp "$here"/../src/{hooks,fwd,conn,dns_rules,net_rules}.c "$here"/../src/{fwd,conn,dns_rules,net_rules,net_old,net_int}.h "$here/test_lwip.c" "$t/seg"
cd "$t"
build() {       # <name> <options>
    local o=$1; shift; mkdir -p "$o"
    local f="-g -std=gnu11 -D_GNU_SOURCE -Wall -Wextra -Wno-unused-parameter $* -I stub -I seg -I hooks -I inc -I shim -I segap"
    for c in lwip_src/*.c; do [ -f "$o/$(basename "$c" .c).o" ] || echo "$c"; done | xargs -r -P 6 -I{} sh -c "gcc $f -c {} -o $o/\$(basename {} .c).o" &&
    ls seg/*.c | xargs -P 6 -I{} sh -c "gcc $f -c {} -o $o/\$(basename {} .c).o" &&
    gcc $f "$o"/*.o -lm -Wl,--wrap=ip_napt_recv -Wl,--wrap=ip_napt_forward -Wl,--wrap=ip_napt_enable_netif -o "$o/run"
}
[ "$WHAT" = test ] || { build speed -O2 -DMEASURE -Wno-unused-function && speed/run; }
[ "$WHAT" = speed ] || { build test -fsanitize=address,undefined -fno-sanitize-recover=undefined && test/run; }
