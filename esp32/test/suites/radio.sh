# The radio: its chip, its update. With the functions of ESP-Hosted that read the radio's first message, cut out of its sources
t_radio() {
    local d=$OUT/radio T=$M/espressif__esp_hosted/host/drivers/transport E=$M/espressif__esp_hosted/common/transport h f
    rm -rf "$d"; mkdir -p "$d"/{driver,freertos,mbedtls}
    cp test/fake_radio/*.h $C/segap_radio/*.[ch] $C/segap_radio/include/*.h test/test_radio.c $E/esp_hosted_transport{,_init}.h "$d/" || return 1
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
