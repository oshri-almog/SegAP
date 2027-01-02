cmake_minimum_required(VERSION 3.16)
set(PROJECT_VER "0.1.0-1")              # this firmware's own version, "1.2.3-4"
set(SEGAP "${CMAKE_CURRENT_LIST_DIR}/../..")
set(SDKCONFIG_DEFAULTS "${SEGAP}/sdkconfig.p4;${SEGAP}/sdkconfig.radio-c6;${SEGAP}/sdkconfig.console-uart0;${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults")
set(EXTRA_COMPONENT_DIRS "${SEGAP}/components" "${SEGAP}/optional/segap_rtl433")      # optional/: see its LICENSING.md
set(COMPONENTS main)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(rtl433)                         # updates are accepted only from an image with the same name
