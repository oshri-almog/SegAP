# lane_wire.h lies in esp32/radio, where the radio's own firmware finds it too. A new file in src/ is found when CMake runs again
# (idf.py reconfigure). ESP-Hosted comes with segap_radio.
# hci_rx_handler() must stand in the file of segap_lane_start(): ESP-Hosted has a weak one that is always there, and a file that nothing else asks
# for would not be linked.
idf_component_register(SRC_DIRS "src" INCLUDE_DIRS "../../radio" PRIV_INCLUDE_DIRS "src" REQUIRES segap
    PRIV_REQUIRES segap_radio esp_hosted esp_timer vfs)

# src/lane.c needs esp_hosted_tx() from ESP-Hosted's private headers, as segap_net's hosted_fix.c
idf_component_get_property(hosted espressif__esp_hosted COMPONENT_LIB)
set_source_files_properties(src/lane.c PROPERTIES INCLUDE_DIRECTORIES "$<TARGET_PROPERTY:${hosted},INCLUDE_DIRECTORIES>")
