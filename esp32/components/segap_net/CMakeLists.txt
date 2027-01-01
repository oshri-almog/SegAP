idf_component_register(
    SRCS "src/net.c" "src/uplink.c" "src/wifi.c" "src/hotspot.c" "src/hotspot_dns.c" "src/ping.c" "src/clock.c" "src/hosted_fix.c" "src/load.c"
         "src/probe.c" "src/lan.c" "src/dhcp_fixed.c" "src/ports.c" "src/hooks.c" "src/fwd.c" "src/conn.c"
         "src/net_rules.c" "src/uplink_rules.c" "src/wifi_rules.c" "src/dns_rules.c"
         "src/net_old.c"        # 0.2: this goes
    PRIV_INCLUDE_DIRS "src" "lwip"
    REQUIRES segap
    PRIV_REQUIRES segap_radio esp_wifi esp_wifi_remote esp_hosted esp_netif esp_event esp_timer lwip mdns json nvs_flash)

# lwIP itself is built with our forwarding (lwip/segap_lwip_hooks.h, src/hooks.c). Its own translation is never used.
idf_component_get_property(lwip lwip COMPONENT_LIB)
target_include_directories(${lwip} PUBLIC "${CMAKE_CURRENT_LIST_DIR}/lwip")
target_compile_definitions(${lwip} PUBLIC ESP_IDF_LWIP_HOOK_FILENAME="segap_lwip_hooks.h")
# Neighbours on all interfaces together: 10 by default, and the hotspot alone takes 10 devices
target_compile_definitions(${lwip} PUBLIC ARP_TABLE_SIZE=64)

# src/hosted_fix.c: faults of ESP-Hosted, mended from outside. The file needs that component's private headers.
idf_component_get_property(hosted espressif__esp_hosted COMPONENT_LIB)
set_source_files_properties(src/hosted_fix.c PROPERTIES INCLUDE_DIRECTORIES "$<TARGET_PROPERTY:${hosted},INCLUDE_DIRECTORIES>")
target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=rpc_slaveif_wifi_ap_get_sta_list" "-Wl,--wrap=esp_hosted_tx"
    # src/hooks.c: our own address translation in place of lwIP's
    "-Wl,--wrap=ip_napt_recv" "-Wl,--wrap=ip_napt_forward" "-Wl,--wrap=ip_napt_enable_netif")
