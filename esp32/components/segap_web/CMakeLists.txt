idf_component_register(
    SRCS "src/web.c" "src/web_api.c" "src/web_doc.c" "src/web_jobs.c" "src/web_rules.c"
    PRIV_INCLUDE_DIRS "src" "${CMAKE_CURRENT_BINARY_DIR}"
    REQUIRES segap
    PRIV_REQUIRES esp_http_server json mbedtls esp_timer lwip esp_netif)

set(page "${CMAKE_CURRENT_BINARY_DIR}/index.html.gz")
set(csp "${CMAKE_CURRENT_BINARY_DIR}/page_csp.h")
idf_build_get_property(python PYTHON)
add_custom_command(OUTPUT "${page}" "${csp}"
    COMMAND ${python} "${COMPONENT_DIR}/pack.py" "${COMPONENT_DIR}/page/index.html" "${page}" "${csp}"
    DEPENDS "${COMPONENT_DIR}/pack.py" "${COMPONENT_DIR}/page/index.html" VERBATIM)
add_custom_target(segap_web_page DEPENDS "${page}" "${csp}")
add_dependencies(${COMPONENT_LIB} segap_web_page)
target_add_binary_data(${COMPONENT_LIB} "${page}" BINARY DEPENDS segap_web_page)
