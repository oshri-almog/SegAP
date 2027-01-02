# A project of your own on SegAP (USING.md), in its top-level CMakeLists.txt, before ESP-IDF's project.cmake:
#
#   include("${SEGAP}/segap.cmake")             # SEGAP: this folder, esp32 of SegAP (a submodule, or $ENV{SEGAP_DIR})
#   segap_project(CONSOLE_UART0 DEFAULTS "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults" COMPONENTS "${CMAKE_CURRENT_LIST_DIR}/components")
#   include($ENV{IDF_PATH}/tools/cmake/project.cmake)
#   project(myapp)
#
# segap_project sets SDKCONFIG_DEFAULTS (SegAP's sdkconfig.p4 and sdkconfig.radio-c6, with CONSOLE_UART0 also sdkconfig.console-uart0, then
# the partition table of this folder by its full path, then DEFAULTS: the project's own win), EXTRA_COMPONENT_DIRS (SegAP's components, then
# COMPONENTS) and, when it isn't set yet, COMPONENTS main. A generated sdkconfig from before keeps its values: delete it after a change here.
get_filename_component(SEGAP "${CMAKE_CURRENT_LIST_DIR}" ABSOLUTE)
if(NOT EXISTS "${SEGAP}/components/segap/CMakeLists.txt" OR NOT EXISTS "${SEGAP}/partitions_16MB.csv")
    message(FATAL_ERROR "segap.cmake: ${SEGAP} is not SegAP's esp32 folder")
endif()

macro(segap_project)
    cmake_parse_arguments(segap_p "CONSOLE_UART0" "" "DEFAULTS;COMPONENTS" ${ARGN})
    # sdkconfig.p4 names the partition table relative to SegAP's own apps; this one holds it for a project anywhere
    file(WRITE "${CMAKE_BINARY_DIR}/sdkconfig.segap" "CONFIG_PARTITION_TABLE_CUSTOM_FILENAME=\"${SEGAP}/partitions_16MB.csv\"\n")
    set(SDKCONFIG_DEFAULTS "${SEGAP}/sdkconfig.p4" "${SEGAP}/sdkconfig.radio-c6")
    if(segap_p_CONSOLE_UART0)
        list(APPEND SDKCONFIG_DEFAULTS "${SEGAP}/sdkconfig.console-uart0")
    endif()
    list(APPEND SDKCONFIG_DEFAULTS "${CMAKE_BINARY_DIR}/sdkconfig.segap" ${segap_p_DEFAULTS})
    set(EXTRA_COMPONENT_DIRS "${SEGAP}/components" ${segap_p_COMPONENTS})
    if(NOT COMPONENTS)
        set(COMPONENTS main)
    endif()
endmacro()
