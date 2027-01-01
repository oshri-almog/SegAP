cmake_minimum_required(VERSION 3.16)
set(SEGAP "${CMAKE_CURRENT_LIST_DIR}/../..")                # where SegAP's folder esp32 lies
set(PROJECT_VER "1.0.0-1")                                  # this project's own version
set(SDKCONFIG_DEFAULTS "${SEGAP}/sdkconfig.p4;${SEGAP}/sdkconfig.radio-c6;${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults")
set(EXTRA_COMPONENT_DIRS "${SEGAP}/components")
set(COMPONENTS main)                                        # only what main needs
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(sensor)                                             # updates are accepted only from an image with the same name
