# A new file in src/ is found when CMake runs again (idf.py reconfigure)
idf_component_register(SRC_DIRS "src" PRIV_INCLUDE_DIRS "src" REQUIRES segap PRIV_REQUIRES json esp_timer esp_driver_uart esp_driver_gpio lwip)
