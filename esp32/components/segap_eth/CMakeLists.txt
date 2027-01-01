# A new file in src/ is found when CMake runs again (idf.py reconfigure)
idf_component_register(SRC_DIRS "src" PRIV_INCLUDE_DIRS "src" REQUIRES segap
    PRIV_REQUIRES esp_eth esp_netif esp_event esp_timer esp_driver_gpio esp_driver_spi)
