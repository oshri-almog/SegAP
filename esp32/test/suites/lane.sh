# The lane: both ends, joined by a pretended bus. And whether the linked firmware really has our end of it
t_lane() {
    local d=$OUT/lane h
    rm -rf "$d"; mkdir -p "$d"/{segap,freertos}
    cp test/fake_lane/*.[ch] test/test_lane.c radio/lane_wire.h radio/main/segap_lane_cp.[ch] $C/segap_lane/src/lane.c $C/segap_lane/src/lane_int.h $C/segap_radio/include/segap_radio.h "$d/" || return 1
    cp test/fake_lane/segap/core.h $C/segap/include/segap/lane.h "$d/segap/" || return 1
    for h in esp_chip_info esp_flash esp_heap_caps esp_idf_version esp_system esp_timer esp_wifi esp_hosted_interface interface transport_drv \
        freertos/FreeRTOS freertos/idf_additions freertos/message_buffer freertos/queue freertos/semphr freertos/task; do
        echo '#include "fake_lane.h"' >"$d/$h.h"
    done
    (cd "$d" && gcc $F -Wno-unused-parameter -I . ./*.c -o t && timeout 120 ./t)
}
# ESP-Hosted's own hci_rx_handler() is weak and always there. If the linker takes that one, every frame is dropped without a word
t_lane_link() {
    local a e n=0 s
    for a in apps/*/build/*.elf; do
        [ -f "$a" ] && [ "$a" -nt $C/segap_lane/src/lane.c ] || continue
        s=$(nm "$a") || return 1
        grep -q ' T segap_start$' <<<"$s" || continue       # an app without SegAP
        grep -q ' T hci_rx_handler$' <<<"$s" || { echo "$a: hci_rx_handler isn't ours"; return 1; }
        n=$((n + 1))
    done
    echo "$n newly linked firmware images have our hci_rx_handler"
}
