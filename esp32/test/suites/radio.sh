# The radio: its chip, its update. With the functions of ESP-Hosted that read the radio's first message, cut out of its sources
t_radio() {
    local d=$OUT/radio T=$M/espressif__esp_hosted/host/drivers/transport E=$M/espressif__esp_hosted/common/transport h f
    rm -rf "$d"; mkdir -p "$d"/{driver,freertos,mbedtls}
    cp test/fake_radio/*.h radio/*.h $C/segap_radio/*.[ch] $C/segap_radio/include/*.h test/test_radio.c $E/esp_hosted_transport{,_init}.h "$d/" || return 1
    for h in driver/gpio esp_heap_caps esp_hosted esp_log esp_partition esp_timer freertos/FreeRTOS freertos/task mbedtls/sha256 nvs; do
        echo '#include "fake_radio.h"' >"$d/$h.h"
    done
    grep '^#define ESP_PRIV_FIRMWARE_CHIP_' $T/transport_drv.h >"$d/hosted.inc"
    sed -n '/^\/\* interface header \*\//,/^} interface_buffer_handle_t;/p' $T/transport_drv.h >>"$d/hosted.inc"
    sed -n '/^typedef struct slave_config {/,/^}/p; /^#define CHECK_TLV_LEN/,/[^\\]$/p; /^#define MAX_LEN_INIT/p; /^#define LENGTH_/p; /^static char chip_type/p
        /^static inline uint32_t tlv_uint8_to_uint32/,/^}/p' $T/transport_drv.c >>"$d/hosted.inc"
    for f in get_chip_str_from_id verify_host_config_for_slave process_init_event process_event process_priv_communication; do
        sed -n "/^[a-z].*[ *]$f(.*)\$/,/^}/p" $T/transport_drv.c
    done >"$d/hosted_init.inc"
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-type-limits -Wno-format-truncation -DCONFIG_ESP_HOSTED_CP_TARGET_ESP32C6=1 -DCONFIG_ESP_HOSTED_SDIO_HOST_INTERFACE=1 -DCONFIG_ESP_HOSTED_SDIO_GPIO_RESET_SLAVE=54 \
        -I . test_radio.c segap_radio.c radio_chip.c -o t && timeout 60 ./t)
}
# The files: mkradio.py and radio_image.h say the same, our patch fits ESP-Hosted's slave, release.sh makes one SHA256SUMS of all
t_radio_files() {
    local d=$OUT/radio_files S=$M/espressif__esp_hosted/slave k chip
    rm -rf "$d"; mkdir -p "$d/w/slave"
    cp -r "$S/main" "$d/w/slave/" || return 1
    (cd "$d/w" && GIT_CEILING_DIRECTORIES="$d" git apply "$OLDPWD/radio/patches/esp_hosted-2.13.1-slave.patch") || return 1
    [ "$(grep -l 'segap_lane_cp\.h' "$d"/w/slave/main/*.c | wc -l)" = 2 ] || { echo "the patch changed nothing"; return 1; }
    cat >"$d/read.c" <<'X'
#include <stdio.h>
#include <string.h>
#include "radio_image.h"
int main(int n, char **a) {
    radio_image_t h; FILE *f = fopen(a[1], "rb");
    if (n < 2 || !f || fread(&h, sizeof h, 1, f) != 1 || memcmp(h.magic, RADIO_MAGIC, 8)) return 1;
    fseek(f, 0, SEEK_END); long size = ftell(f); fseek(f, RADIO_IMAGE_AT, SEEK_SET);
    printf("%u %u %s %d %d\n", h.chip, h.build, h.version, size == RADIO_IMAGE_AT + (long)h.size, fgetc(f));
    return 0;
}
X
    gcc $F -I radio "$d/read.c" -o "$d/read" || return 1
    for k in "13 esp32c6" "23 esp32c5"; do
        chip=${k#* }
        python3 - "$d/$chip.bin" "${k% *}" <<'X' || return 1
import struct, sys
b = bytearray(70000); b[0] = 0xE9; b[12:14] = struct.pack('<H', int(sys.argv[2])); b[32:36] = b'\x32\x54\xcd\xab'; b[48:54] = b'2.13.1'
open(sys.argv[1], 'wb').write(b)
X
        python3 tools/mkradio.py "$d/$chip.bin" 2.13.1 1 "$d/$chip.radio" || return 1
        [ "$("$d/read" "$d/$chip.radio")" = "${k% *} 1 2.13.1 1 233" ] || { echo "$chip: mkradio.py and radio_image.h differ"; return 1; }
    done
    for k in "2.13.1-1 1" "2.13.0 1" "2.13.1 0" "2.13.1 65536" "2.13.1 x"; do
        python3 tools/mkradio.py "$d/esp32c5.bin" $k "$d/no" 2>/dev/null && { echo "mkradio.py took $k"; return 1; }
    done
    echo "aa  segap_1.0.0_b-rev1.bin" >"$d/SHA256SUMS"; echo "bb  segap-radio_1_esp32c5.bin" >>"$d/SHA256SUMS"
    bash tools/release.sh radio "$d" "$d/esp32c5.radio" && bash tools/release.sh radio "$d" "$d/esp32c6.radio" || return 1
    [ "$(wc -l <"$d/SHA256SUMS")" = 3 ] && grep -q '^aa  segap_1.0.0_b-rev1.bin$' "$d/SHA256SUMS" && (cd "$d" && grep radio SHA256SUMS | sha256sum -c) || { cat "$d/SHA256SUMS"; return 1; }
    { cat "$d/esp32c5.radio"; echo 'C:/Users/somebody/x.c'; } >"$d/bad"
    bash tools/release.sh radio "$d" "$d/bad" && { echo "release.sh took a path"; return 1; }
    echo "the files for the radio fit"
}
