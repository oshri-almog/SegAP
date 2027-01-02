# now_seal.c is the gateway's own: the format "segap" exists only once
set(NOW "${CMAKE_CURRENT_LIST_DIR}/../../../components/segap_espnow/src")
idf_component_register(SRCS "main.c" "${NOW}/now_seal.c" PRIV_INCLUDE_DIRS "${NOW}"
    PRIV_REQUIRES esp_wifi esp_event esp_timer esp_driver_gpio nvs_flash mbedtls)
