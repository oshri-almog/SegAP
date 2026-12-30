cmake_minimum_required(VERSION 3.16)
# The firmware's version, "1.2.3-4": main.c passes it on, updates compare it with the version asked for. The project's name
# counts too: an update is accepted only from an image with the same one.
set(PROJECT_VER "0.2.0-4")
set(SDKCONFIG_DEFAULTS "${CMAKE_CURRENT_LIST_DIR}/../../sdkconfig.p4;${CMAKE_CURRENT_LIST_DIR}/../../sdkconfig.radio-c6")
set(EXTRA_COMPONENT_DIRS "${CMAKE_CURRENT_LIST_DIR}/../../components")
set(COMPONENTS main)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(segap)
