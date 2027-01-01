# Ethernet. eth.c runs with SegAP's own headers; the hardware under it (eth_hw.c) is played by the test.
t_eth() {
    local d=$OUT/eth h
    rm -rf "$d"; mkdir -p "$d/freertos"
    for h in esp_err esp_log_level esp_netif esp_netif_ip_addr esp_http_server esp_heap_caps esp_timer freertos/{FreeRTOS,idf_additions,semphr,task}; do
        echo '#include "idf.h"' >"$d/$h.h"
    done
    cp -r test/fake_eth/idf.h $C/segap/include/* $C/segap_eth/src/{eth.c,eth_int.h,eth_rules.c,eth_rules.h} "$J"/cJSON.[ch] test/test_eth.c "$d/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -I . test_eth.c eth_rules.c cJSON.c -lm -o t && timeout 300 ./t)
}
