# A new file in src/ is found when CMake runs again (idf.py reconfigure). src/now_seal.c is also built into apps/now_sender.
idf_component_register(SRC_DIRS "src" PRIV_INCLUDE_DIRS "src" REQUIRES segap
    PRIV_REQUIRES segap_lane json mbedtls nvs_flash esp_timer)
