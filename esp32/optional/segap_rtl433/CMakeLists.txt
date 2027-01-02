# rtl_433's decoders (GPL-2.0-or-later) and rtl_433_ESP (LGPL/GPL-3.0) are in lib/: read LICENSING.md before you add this component to a firmware.
get_filename_component(pack "${CMAKE_CURRENT_LIST_DIR}/../../components/segap_web/pack.py" ABSOLUTE)
set(page "${CMAKE_CURRENT_BINARY_DIR}/live_data.c")
if(NOT CMAKE_BUILD_EARLY_EXPANSION)
    idf_build_get_property(python PYTHON)
    execute_process(COMMAND ${python} "${pack}" "${CMAKE_CURRENT_LIST_DIR}/page/live.html" "${page}" live RESULT_VARIABLE failed)
    if(failed)
        message(FATAL_ERROR "pack.py failed")
    endif()
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${pack}" "${CMAKE_CURRENT_LIST_DIR}/page/live.html")
endif()
# A new file is found when CMake runs again (idf.py reconfigure)
file(GLOB sources RELATIVE "${CMAKE_CURRENT_LIST_DIR}" "${CMAKE_CURRENT_LIST_DIR}/src/*.cpp" "${CMAKE_CURRENT_LIST_DIR}/compat/*.cpp"
     "${CMAKE_CURRENT_LIST_DIR}/lib/src/rtl_433/*.c" "${CMAKE_CURRENT_LIST_DIR}/lib/src/rtl_433/devices/*.c")
idf_component_register(SRCS ${sources} "${page}"
    INCLUDE_DIRS "include" PRIV_INCLUDE_DIRS "compat" "src" "lib/src" "lib/include"
    REQUIRES segap PRIV_REQUIRES json nvs_flash esp_http_server esp_timer esp_driver_gpio esp_driver_spi radiolib)
# As in the project this comes from: undecoded signals are reported too, and only errors, warnings and notices are logged
target_compile_definitions(${COMPONENT_LIB} PRIVATE PUBLISH_UNPARSED LOG_LEVEL=4 RTL433_STATUS_INTERVAL_MS=3600000 $<$<COMPILE_LANGUAGE:C>:exit=rtl433_exit>)
target_compile_options(${COMPONENT_LIB} PRIVATE -O2 -w)
