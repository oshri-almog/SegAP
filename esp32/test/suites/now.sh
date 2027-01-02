# ESP-NOW: the radio's part, the formats and the encryption, the service on the ESP32-P4
t_now_cp() {        # segap_now_cp.c is included by the test itself
    local d=$OUT/now_cp
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_now/cp "$d/" && cp radio/lane_wire.h radio/main/segap_{lane_cp.h,now_rules.h,now_rules.c,now_cp.c} test/test_now_cp.c "$d/src/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -I cp -I src src/test_now_cp.c src/segap_now_rules.c -o t && timeout 120 ./t)
}
t_now() {           # espnow.c is included by the test itself
    local d=$OUT/now S=$C/segap_espnow/src L=$IDF/components/mbedtls/mbedtls
    rm -rf "$d"; mkdir -p "$d/src" "$d/tls"
    cp -r test/fake_now/p4 test/agent/shim $C/segap/include test/fake_now/now_tls.h "$d/" && rm -r "$d/shim/freertos"
    cp $L/library/{aes,ccm,block_cipher,platform_util,platform,constant_time}.c $L/library/*.h "$d/tls/" && cp -r $L/include "$d/tls/include" || return 1
    cp $S/* radio/lane_wire.h "$J"/cJSON.[ch] test/test_now.c "$d/src/" || return 1
    (cd "$d" && (cd tls && gcc -g -O1 -w -DMBEDTLS_CONFIG_FILE='"now_tls.h"' -I .. -I . -I include -c ./*.c) &&
        gcc $F -O1 -Wno-unused-parameter -Wno-missing-field-initializers -DMBEDTLS_CONFIG_FILE='"now_tls.h"' -I p4 -I shim -I include -I src -I . -I tls/include \
        src/{test_now,now_formats,now_seal,cJSON}.c tls/*.o -lm -o t && ASAN_OPTIONS=detect_leaks=0 timeout 200 ./t)
}
