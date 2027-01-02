idf_component_register(SRCS main.c zb.c lamp.c sensor.c coord.c sniff.c
                       PRIV_REQUIRES nvs_flash console esp_timer ieee802154 esp_hw_support)
