# A new file in src/ is found when CMake runs again (idf.py reconfigure)
idf_component_register(SRC_DIRS "src" PRIV_INCLUDE_DIRS "src" REQUIRES segap
    PRIV_REQUIRES esp_netif esp_timer esp_event esp_hw_support esp_rom hal soc esp_driver_gpio esp_mm)
