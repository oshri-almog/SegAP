cmake_minimum_required(VERSION 3.16)
# Zigbee with the stack on the ESP32-P4 and SegAP's radio firmware as its 802.15.4 radio (README.md). Not SegAP: only its radio and lane, and
# components/segap here in place of the real one, for the few calls these two make.
set(PROJECT_VER "0.1.0")
include(${CMAKE_CURRENT_LIST_DIR}/../../settings.cmake)
list(APPEND SDKCONFIG_DEFAULTS "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.zigbee")
set(EXTRA_COMPONENT_DIRS "${CMAKE_CURRENT_LIST_DIR}/../../components/segap_lane" "${CMAKE_CURRENT_LIST_DIR}/../../components/segap_radio")
set(COMPONENTS main)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(dev_zigbee)
