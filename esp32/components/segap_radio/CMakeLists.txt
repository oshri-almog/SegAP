idf_component_register(SRCS "segap_radio.c" INCLUDE_DIRS "include" REQUIRES esp_partition PRIV_REQUIRES esp_hosted nvs_flash mbedtls esp_timer esp_driver_gpio)
