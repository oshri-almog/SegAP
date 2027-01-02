# In place of SegAP's own component of this name: its headers, the console's input line, and the few calls segap_lane and segap_radio make
set(real "../../../../components/segap")
idf_component_register(SRCS "stub.c" "${real}/src/line.c" "${real}/src/text.c" INCLUDE_DIRS "${real}/include" "${real}/src"
    REQUIRES json esp_http_server esp_netif log freertos)
