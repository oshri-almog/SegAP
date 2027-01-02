idf_component_register(SRCS "main.c" "wifi.c" "zb.c" "zb_radio.c" "zb_again.cpp" "zb_queue.c" "zcl_text.c"
    PRIV_REQUIRES segap segap_lane segap_radio esp_wifi esp_netif esp_event nvs_flash esp_timer esp_driver_uart console vfs espcoredump esp_app_format openthread esp-zigbee-lib esp_http_client lwip)

# zb_again.cpp: two calls between files of OpenThread lead there. It needs their private headers
idf_component_get_property(ot openthread COMPONENT_LIB)
set_source_files_properties(zb_again.cpp PROPERTIES INCLUDE_DIRECTORIES "$<TARGET_PROPERTY:${ot},INCLUDE_DIRECTORIES>")
target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=exit")
foreach(f _ZN2ot6Spinel12SpinelDriver34SetCoprocessorResetFailureCallbackEPFvPvES2_ _ZN2ot6Spinel11RadioSpinel12SetCallbacksERKNS0_20RadioSpinelCallbacksE)
    target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=${f}" "-Wl,-u,__wrap_${f}")       # -u: nothing else asks for this file
endforeach()
