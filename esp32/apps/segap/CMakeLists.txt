cmake_minimum_required(VERSION 3.16)
# The firmware's version, "1.2.3-4": main.c passes it on, updates compare it with the version asked for. The project's name
# counts too: an update is accepted only from an image with the same one.
set(PROJECT_VER "0.3.0-101")
# For tests, and only when asked for: another version of the same code (-DSEGAP_VERSION=0.2.1-2), or an image that is bad on purpose
# (-DSEGAP_BAD=A, B or C: main/bad.c) and can't be taken for a good one. Both stay in the build's cache: -USEGAP_BAD -USEGAP_VERSION.
set(SEGAP_BAD "" CACHE STRING "A, B or C: a firmware that fails on purpose")
set(SEGAP_VERSION "" CACHE STRING "another version than the one above")
if(SEGAP_BAD)
    string(FIND "ABC" "${SEGAP_BAD}" bad)
    math(EXPR bad "901 + ${bad}")
    string(REGEX REPLACE "-.*" "-${bad}" PROJECT_VER "${PROJECT_VER}")
    message(WARNING "firmware ${PROJECT_VER} is bad on purpose (${SEGAP_BAD})")
elseif(SEGAP_VERSION)
    set(PROJECT_VER "${SEGAP_VERSION}")
endif()
set(SDKCONFIG_DEFAULTS "${CMAKE_CURRENT_LIST_DIR}/../../sdkconfig.p4;${CMAKE_CURRENT_LIST_DIR}/../../sdkconfig.radio-c6")
set(EXTRA_COMPONENT_DIRS "${CMAKE_CURRENT_LIST_DIR}/../../components")
set(COMPONENTS main)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(segap)
