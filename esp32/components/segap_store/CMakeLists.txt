# A new file in src/ is found when CMake runs again (idf.py reconfigure)
idf_component_register(SRC_DIRS "src" PRIV_INCLUDE_DIRS "src" REQUIRES segap
    PRIV_REQUIRES json fatfs sdmmc vfs esp_driver_sdspi esp_driver_sdmmc esp_driver_spi esp_driver_gpio esp_timer)
