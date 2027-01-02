# The radio decoders: rtl_433's own code, compiled for the PC
t_rtl433() {
    local d=$OUT/rtl433 L=optional/segap_rtl433/lib
    rm -rf "$d"; mkdir -p "$d"
    cp -r $L/include $L/src optional/segap_rtl433/compat/rtl433_log.h test/fake_rtl433 test/test_rtl433.c "$d/" || return 1
    sed -n '/if (rtl_433_ESP::ookModulation) {/,/} else {/s/.*memcpy(&cfg->devices\[[0-9]*\], &\([a-zA-Z0-9_]*\),.*/USE(\1)/p' $L/src/signalDecoder_impl.inc >"$d/used.h"
    [ "$(wc -l <"$d/used.h")" -gt 100 ] || return 1
    (cd "$d" && ls src/rtl_433/*.c src/rtl_433/devices/*.c test_rtl433.c | xargs -P8 -n12 gcc -g -O1 -std=gnu11 -D_GNU_SOURCE -w -DPUBLISH_UNPARSED -DLOG_LEVEL=4 -Dexit=rtl433_exit -ffunction-sections \
        -I fake_rtl433 -I include -I src -I . -c && gcc -g -Wl,--gc-sections ./*.o -lm -o t && timeout 120 ./t)
}
