idf_component_register(
    SRCS "src/agent.c" "src/link.c" "src/enroll.c" "src/session.c" "src/ops.c" "src/proto.c" "src/tel.c" "src/relay.c"
         "src/http.c" "src/ws.c" "src/text.c"
    PRIV_INCLUDE_DIRS "src"
    REQUIRES segap
    PRIV_REQUIRES esp-tls mbedtls json lwip esp_netif esp_timer nvs_flash)
