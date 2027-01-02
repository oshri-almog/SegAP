# The page is packed while CMake runs, not by a build rule: build systems that only read CMake's list of sources (PlatformIO)
# then find it too. A changed page or pack.py runs CMake again.
set(page_data "${CMAKE_CURRENT_BINARY_DIR}/page_data.c")
if(NOT CMAKE_BUILD_EARLY_EXPANSION)
    idf_build_get_property(python PYTHON)
    execute_process(COMMAND ${python} "${CMAKE_CURRENT_LIST_DIR}/pack.py" "${CMAKE_CURRENT_LIST_DIR}/page/index.html" "${page_data}"
                    RESULT_VARIABLE failed)
    if(failed)
        message(FATAL_ERROR "pack.py failed")
    endif()
    file(GLOB_RECURSE page_parts CONFIGURE_DEPENDS "${CMAKE_CURRENT_LIST_DIR}/page/*")
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${CMAKE_CURRENT_LIST_DIR}/pack.py" ${page_parts})
endif()

idf_component_register(
    SRCS "src/web.c" "src/web_api.c" "src/web_doc.c" "src/web_jobs.c" "src/web_rules.c" "src/web_diag.c"
         "src/web_cfg.c" "src/web_board.c" "src/web_map.c" "src/web_card.c" "src/web_things.c" "src/web_updates.c" "${page_data}"
    PRIV_INCLUDE_DIRS "src"
    REQUIRES segap
    PRIV_REQUIRES esp_http_server json mbedtls esp_timer lwip esp_netif)
