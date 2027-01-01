# The headers of all SegAP components lie here (include/segap/). This component needs the others only for linking, they need
# it for the headers: the circle is intended.
idf_component_register(
    SRCS "src/segap.c" "src/flash.c" "src/events.c" "src/status.c" "src/config.c" "src/config_store.c" "src/config_rules.c" "src/text.c"
         "src/log.c" "src/log_ring.c" "src/boards.c" "src/console.c" "src/line.c" "src/update.c" "src/fw_image.c" "src/fw_slots.c"
         "src/bootguard.c" "src/supervisor.c" "src/coredump.c" "src/main_port.c" "src/pins.c" "src/plan.c" "src/plan_build.c" "src/channels.c"
    INCLUDE_DIRS "include"
    PRIV_INCLUDE_DIRS "src"
    REQUIRES json esp_http_server esp_netif log freertos
    PRIV_REQUIRES segap_net segap_usb segap_eth segap_usbport segap_gps segap_store segap_ts segap_agent segap_web littlefs nvs_flash mbedtls app_update esp_http_client
                  esp_partition esp_timer esp_event esp_psram esp_app_format esp_driver_gpio esp_driver_usb_serial_jtag
                  esp_driver_uart bootloader_support espcoredump esp_rom esp_hw_support hal soc)
