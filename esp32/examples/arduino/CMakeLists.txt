cmake_minimum_required(VERSION 3.16)
set(SEGAP "${CMAKE_CURRENT_LIST_DIR}/../..")                # where SegAP's folder esp32 lies
set(PROJECT_VER "1.0.0-1")                                  # this project's own version
set(SDKCONFIG_DEFAULTS "${SEGAP}/sdkconfig.p4;${SEGAP}/sdkconfig.radio-c6;${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults")
# APPEND: PlatformIO has put the Arduino core in there. With idf.py, name its folder in the environment (arduino-esp32 3.3.11).
list(APPEND EXTRA_COMPONENT_DIRS "${SEGAP}/components")
if(DEFINED ENV{ARDUINO_CORE})
    list(APPEND EXTRA_COMPONENT_DIRS "$ENV{ARDUINO_CORE}")
endif()
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(arduino-sensor)
