idf_component_register(
    SRCS "src/ncm.c" "src/console_parse.c" "src/board_rules.c" "src/port_cycle.c"
         "src/usb_dev.c" "src/usb_nif.c" "src/usb_boards.c" "src/board_http.c"
    PRIV_INCLUDE_DIRS "src"
    REQUIRES segap
    PRIV_REQUIRES usb esp_netif esp_event esp_timer esp_http_client lwip json nvs_flash mbedtls)
