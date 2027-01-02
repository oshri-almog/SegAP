# The headers of all SegAP components lie here (include/segap/). This component needs the others only for linking, they need
# it for the headers: the circle is intended.
idf_component_register(
    SRCS "src/segap.c" "src/flash.c" "src/events.c" "src/status.c" "src/config.c" "src/config_store.c" "src/config_rules.c" "src/text.c"
         "src/log.c" "src/log_ring.c" "src/boards.c" "src/console.c" "src/line.c" "src/update.c" "src/fw_image.c" "src/fw_slots.c"
         "src/guard_rules.c" "src/bootguard.c" "src/supervisor.c" "src/main_port.c" "src/coredump.c" "src/console_rules.c" "src/console_look.c"
         "src/pins.c" "src/pin_rules.c" "src/plan.c" "src/plan_build.c" "src/channels.c"
    INCLUDE_DIRS "include"
    PRIV_INCLUDE_DIRS "src" "../../radio"       # radio_image.h: a file for the radio
    REQUIRES json esp_http_server esp_netif log freertos
    PRIV_REQUIRES segap_net segap_usb segap_eth segap_usbport segap_gps segap_store segap_lane segap_things segap_espnow segap_ts segap_agent segap_web littlefs nvs_flash mbedtls app_update esp_http_client
                  esp_partition esp_timer esp_event esp_psram esp_app_format esp_driver_gpio esp_driver_usb_serial_jtag
                  esp_driver_uart bootloader_support espcoredump spi_flash hal soc esp_hw_support esp_rom esp_system riscv)

# bootguard.c: notes down a crash before ESP-IDF's handler writes its dump. supervisor.c: a planned restart whose handlers hang.
target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_panic_handler" "-Wl,--wrap=esp_restart")
