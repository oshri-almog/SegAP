idf_component_register(SRCS "segap_radio.c" "radio_chip.c" INCLUDE_DIRS "include" PRIV_INCLUDE_DIRS "../../radio" REQUIRES esp_partition PRIV_REQUIRES esp_hosted nvs_flash mbedtls esp_timer esp_driver_gpio)
target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_hosted_init" "-Wl,--wrap=process_priv_communication")
