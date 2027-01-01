#!/bin/bash
# Builds IDF's lwIP with segap_net's hooks for the PC and runs test_lwip.c. In WSL, from anywhere.
set -e
here=$(cd "$(dirname "$0")" && pwd); idf=${IDF:-/mnt/c/esp/v5.5.5/esp-idf}/components
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
cp -r "$idf/lwip/lwip/src" "$idf/lwip/lwip/contrib/ports/unix/port/include" "$idf"/json/cJSON/cJSON.[ch] "$here/stub" "$here/../lwip" "$t"     # /mnt/c is slow
mkdir "$t/seg"; cp "$here"/../src/lwip_hooks.c "$here"/../src/{net_rules,net_old,dns_rules,wan_side}.[ch] "$here/test_lwip.c" "$t/seg"       # away from the real net_int.h
cd "$t"
gcc -g -std=gnu11 -fsanitize=address,undefined -Wall -Wextra -Wno-unused-parameter -I stub -I seg -I lwip -I src/include -I include -I . seg/*.c cJSON.c \
    src/core/{def,inet_chksum,init,ip,mem,memp,netif,pbuf,raw,stats,sys,tcp,tcp_in,tcp_out,timeouts,udp}.c src/core/ipv4/*.c src/netif/ethernet.c -lm -o test
./test
