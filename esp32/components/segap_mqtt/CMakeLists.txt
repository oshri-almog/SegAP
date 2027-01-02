# MQTT and Home Assistant with ESP-IDF's esp-mqtt (MQTT.md). A new file in src/ is found when CMake runs again (idf.py reconfigure)
idf_component_register(SRC_DIRS "src" PRIV_INCLUDE_DIRS "src" REQUIRES segap PRIV_REQUIRES mqtt esp-tls mbedtls json lwip esp_timer esp_netif)

# esp-mqtt's task takes its stack from internal memory, which is short here: psram/mqtt_psram.h gives it PSRAM instead. The mqtt
# component was added before this one (it is a requirement), so its library target exists.
idf_component_get_property(mqtt_lib mqtt COMPONENT_LIB)
target_sources(${mqtt_lib} PRIVATE "${CMAKE_CURRENT_LIST_DIR}/psram/mqtt_psram.c")
target_include_directories(${mqtt_lib} PRIVATE "${CMAKE_CURRENT_LIST_DIR}/psram")
target_compile_options(${mqtt_lib} PRIVATE "SHELL:-include \"${CMAKE_CURRENT_LIST_DIR}/psram/mqtt_psram.h\"")
