# A new file in src/ is found when CMake runs again (idf.py reconfigure)
set(sources "src")
set(headers "src")
if(CONFIG_SEGAP_USBPORT_NETWORK)        # our copy of TinyUSB: tinyusb/README.segap.md
    set(t "tinyusb/src")
    list(APPEND sources "${t}" "${t}/common" "${t}/device" "${t}/class/cdc" "${t}/class/net" "${t}/portable/synopsys/dwc2")
    list(APPEND headers "${t}")
endif()
idf_component_register(SRC_DIRS ${sources} PRIV_INCLUDE_DIRS ${headers} REQUIRES segap
    PRIV_REQUIRES usb esp_netif esp_timer esp_event esp_hw_support esp_rom hal soc esp_driver_gpio esp_mm)
