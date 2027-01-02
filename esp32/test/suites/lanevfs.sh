# The RCP's stream: lane.c and lane_vfs.c under ESP-IDF's own VFS, and OpenThread's host side above them, which has to live through restarts of the radio
t_lanevfs() {
    local d=$OUT/lanevfs z=${OT_IDF:-/mnt/c/esp/v5.5.6/esp-idf}/components h ot o
    [ -f "$z/openthread/src/spinel/esp_radio_spinel_uart_transport.cpp" ] || { echo "needs ESP-IDF 5.5.6 in OT_IDF"; return 1; }
    ot=$d/openthread
    rm -rf "$d"; mkdir -p "$d"/{segap,freertos,sys,driver,soc,hal,include} "$ot"
    cp test/fake_lane/fake_lane.h test/fake_lane/rtos.c test/fake_ot/fake_ot.h test/fake_ot/ot_rest.cpp test/test_lane_vfs.c radio/lane_wire.h $C/segap_lane/src/lane.c $C/segap_lane/src/lane_int.h \
        $C/segap_lane/src/lane_vfs.c $C/segap_radio/include/segap_radio.h apps/dev_zigbee/main/zb_again.cpp "$z"/vfs/{vfs.c,include/esp_vfs_ops.h,include/esp_vfs.h,private_include/esp_vfs_private.h} \
        "$z"/ieee802154/include/esp_ieee802154_types.h "$d/" || return 1
    cp "$z"/vfs/include/esp_vfs.h "$d/include/"
    cp test/fake_lane/segap_int.h "$d/" && cp test/fake_lane/segap/core.h $C/segap/include/segap/lane.h "$d/segap/" || return 1
    # OpenThread's core only for its headers
    (cd "$z/openthread" && find private_include include src/spinel openthread/include openthread/src/lib openthread/src/include openthread/src/ncp openthread/src/core \( -name '*.h' -o -name '*.hpp' \
        -o -path 'src/spinel/*.cpp' -o -path '*/src/lib/*.c*' -o -path '*/core/common/error.cpp' -o -path '*/core/common/string.cpp' \) -print0 | tar c --null -T -) | tar x -C "$ot" || return 1
    for h in esp_heap_caps esp_idf_version esp_system esp_timer transport_drv esp_log esp_err esp_check esp_vfs_dev esp_vfs_common esp_event_base esp_netif_types \
        freertos/FreeRTOS freertos/idf_additions freertos/message_buffer freertos/queue freertos/semphr freertos/task \
        driver/uart driver/uart_vfs driver/gpio driver/spi_master driver/spi_slave driver/usb_serial_jtag soc/gpio_num hal/gpio_types hal/uart_types; do
        echo '#include "fake_ot.h"' >"$d/$h.h"
    done
    echo '#include <sys/types.h>' | tee "$d"/sys/{reent,lock}.h >/dev/null
    cp test/fake_ot/sdkconfig.h "$d/"
    (
        cd "$d" || exit 1
        O="-I . -I $ot/include -I $ot/openthread/include -I $ot/private_include -I $ot/openthread/src -I $ot/openthread/src/core -I $ot/openthread/src/include -I $ot/openthread/src/lib
            -I $ot/openthread/src/lib/hdlc -I $ot/openthread/src/lib/spinel"
        # 64 files at most, as on the chip; and the names at the end of vfs.c belong to Linux here
        sed -i 's/FD_SETSIZE \/\*/64 \/*/' esp_vfs.h include/esp_vfs.h
        python3 - <<'P' || exit 1
t = open('vfs.c').read()
t = t[:t.index('/* Create aliases for newlib syscalls')]
# nor does a folder look inside as newlib's does
open('vfs.c', 'w').write(t[:t.index('DIR* esp_vfs_opendir(')] + t[t.index('int esp_vfs_mkdir('):])
P
        W="-Wno-unused-parameter -Wno-sign-compare -Wno-missing-field-initializers"
        for o in lane.c lane_vfs.c rtos.c test_lane_vfs.c; do gcc $F $W -include fake_ot.h $O -c $o -o ${o%.*}.o || exit 1; done
        gcc $F $W -w -include fake_ot.h $O -c vfs.c -o vfs.o || exit 1
        gcc $F -w $O -c $ot/openthread/src/lib/spinel/spinel.c -o spinel.o || exit 1
        P="${F/-std=gnu11/-std=gnu++17} -w $O -DOPENTHREAD_CONFIG_FILE=\"openthread-core-esp32x-spinel-config.h\" -DOPENTHREAD_PROJECT_LIB_CONFIG_FILE=\"openthread-core-esp32x-spinel-config.h\" -include fake_ot.h"
        for o in $ot/src/spinel/*.cpp $ot/openthread/src/lib/spinel/{spinel_buffer,spinel_decoder,spinel_encoder,spinel_helper,radio_spinel,spinel_driver,logger}.cpp \
            $ot/openthread/src/lib/hdlc/hdlc.cpp $ot/openthread/src/core/common/{error,string}.cpp zb_again.cpp ot_rest.cpp; do
            [ -f "$o" ] || continue
            g++ $P $([[ $o == *uart_* ]] && echo -DFAKE_FILES) -c $o -o $(basename ${o%.*}).o || exit 1
        done
        g++ -fsanitize=address,undefined -Wl,--wrap=_ZN2ot6Spinel12SpinelDriver34SetCoprocessorResetFailureCallbackEPFvPvES2_ \
            -Wl,--wrap=_ZN2ot6Spinel11RadioSpinel12SetCallbacksERKNS0_20RadioSpinelCallbacksE ./*.o -o t || exit 1
        mkdir one && mv zb_again.o one/ && g++ -fsanitize=address,undefined ./*.o -o t1 || exit 1
        timeout 120 ./t || exit 1
        timeout 120 ./t1 once >one.txt; [ $? = 1 ] && grep -q "the second start" one.txt || { echo "without zb_again.cpp the second start works too, or something else fails"; cat one.txt; exit 1; }
    )
}
# What Zigbee devices answer, as text: values, records, random bytes
t_zcl_text() { plain zcl_text "" apps/dev_zigbee/main/zcl_text.[ch]; }
