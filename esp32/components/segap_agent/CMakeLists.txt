idf_component_register(
    SRCS "src/agent.c" "src/link.c" "src/enroll.c" "src/session.c" "src/ops.c" "src/proto.c" "src/tel.c" "src/relay.c"
         "src/http.c" "src/ws.c" "src/text.c" "src/blob.c" "src/boards.c" "src/arms.c" "src/telbuf.c" "src/release.c" "src/get.c" "src/ops_esp32.c" "src/ops_things.c" "src/card.c"
         "src/updater.c" "src/updater_rules.c"
    PRIV_INCLUDE_DIRS "src" "../../radio"
    REQUIRES segap
    PRIV_REQUIRES esp-tls mbedtls json lwip esp_netif esp_timer nvs_flash pthread esp_app_format)
