# Tailscale: routes, and ts.c as a whole with a pretended library (ts.c is included by the test itself)
t_ts() {
    local d=$OUT/ts S=$C/segap_ts/src L=$C/microlink
    rm -rf "$d"; mkdir -p "$d/src" "$d/freertos"
    cp -r test/fake_ts test/agent/shim $C/segap/include "$d/"
    rm -r "$d/shim/freertos" "$d/shim/nvs.h" "$d/shim/esp_timer.h"
    cp test/fake_boards/freertos/*.h "$d/freertos/"
    cp $S/ts.c $S/ts_rules.[ch] $L/include/{microlink,ml_routes,ml_filter}.h $L/src/{ml_routes,ml_filter}.c "$J"/cJSON.[ch] test/test_ts.c "$d/src/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -DCONFIG_ML_SUBNET_ROUTER=1 -DCONFIG_ML_MAX_PEERS=64 -I fake_ts -I shim -I . -I include -I src \
        src/{test_ts,ts_rules,ml_routes,ml_filter,cJSON}.c -lm -o t && timeout 120 ./t)
}
