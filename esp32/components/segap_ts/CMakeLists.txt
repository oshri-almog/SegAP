idf_component_register(SRCS "src/ts.c" "src/ts_rules.c" PRIV_INCLUDE_DIRS "src" REQUIRES segap PRIV_REQUIRES microlink nvs_flash mbedtls lwip esp_timer json)
